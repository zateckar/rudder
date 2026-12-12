package runtime

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

const (
	testGeneration = "11111111-1111-4111-8111-111111111111"
	testSession    = "22222222-2222-4222-8222-222222222222"
)

type transition struct {
	action Action
	id     string
	done   chan error
}

// fakeBegin stages nothing. errs[i], when set, is returned by the i-th call.
type fakeBegin struct {
	mu    sync.Mutex
	calls []transition
	errs  []error
}

func (f *fakeBegin) begin(_ context.Context, action Action, id string) (<-chan error, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	call := transition{action: action, id: id, done: make(chan error, 1)}
	index := len(f.calls)
	f.calls = append(f.calls, call)
	if index < len(f.errs) && f.errs[index] != nil {
		return nil, f.errs[index]
	}
	return call.done, nil
}

func (f *fakeBegin) call(t *testing.T, index int) transition {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		f.mu.Lock()
		if index < len(f.calls) {
			call := f.calls[index]
			f.mu.Unlock()
			return call
		}
		f.mu.Unlock()
		if time.Now().After(deadline) {
			t.Fatalf("transition %d was never begun", index)
		}
		time.Sleep(time.Millisecond)
	}
}

func (f *fakeBegin) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func newTestCoordinator(t *testing.T, phase string, begin *fakeBegin) *Coordinator {
	t.Helper()
	c, err := NewCoordinator(testGeneration, testSession, map[string]bool{"web": true}, time.Nanosecond, phase, begin.begin)
	if err != nil {
		t.Fatal(err)
	}
	idleNow(c)
	return c
}

// idleNow backdates activity: coarse clocks can make a 1ns idle period not yet elapsed.
func idleNow(c *Coordinator) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lastActivity = time.Time{}
}

func request(c *Coordinator, kind, handle string) AdmissionResponse {
	response, release, err := c.Handle(context.Background(), AdmissionRequest{
		Type: kind, Session: testSession, Generation: testGeneration, Route: "web", Handle: handle,
	})
	if release != nil {
		release()
	}
	if err != nil {
		return AdmissionResponse{Phase: "error", Error: err.Error()}
	}
	return response
}

func waitPhase(t *testing.T, c *Coordinator, want string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for c.Phase() != want {
		if time.Now().After(deadline) {
			t.Fatalf("phase %q, want %q", c.Phase(), want)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestUnchangedBeginFailureRestoresThePreviousPhase(t *testing.T) {
	begin := &fakeBegin{errs: []error{fmt.Errorf("journal busy: %w", ErrUnchanged), errors.New("dispatch outcome unknown")}}
	c := newTestCoordinator(t, "warm", begin)
	if err := c.CheckIdle(context.Background()); !errors.Is(err, ErrUnchanged) {
		t.Fatalf("CheckIdle: %v", err)
	}
	if got := request(c, "admit", ""); got.Phase != "warm" {
		t.Fatalf("an unchanged app must keep serving, got %q", got.Phase)
	}
	// An ambiguous failure may have reached the worker, so admission closes.
	idleNow(c)
	if err := c.CheckIdle(context.Background()); err == nil || c.Phase() != "unavailable" {
		t.Fatalf("ambiguous failure: %v, phase %q", err, c.Phase())
	}
}

func TestRolledBackWakeReturnsToSleepAndCanBeRetried(t *testing.T) {
	begin := &fakeBegin{}
	c := newTestCoordinator(t, "sleeping", begin)
	first := request(c, "wake", "")
	if first.Phase != "starting" || first.Handle == "" {
		t.Fatalf("wake: %+v", first)
	}
	begin.call(t, 0).done <- fmt.Errorf("member failed: %w", ErrUnchanged)
	waitPhase(t, c, "sleeping")
	if got := request(c, "status", first.Handle); got.Phase != "unavailable" {
		t.Fatalf("a failed wake's handle must stop the loading page, got %+v", got)
	}
	if second := request(c, "wake", ""); second.Phase != "starting" || begin.count() != 2 {
		t.Fatalf("retry: %+v after %d transitions", second, begin.count())
	}
}

func TestUncertainCompletionClosesAdmission(t *testing.T) {
	begin := &fakeBegin{}
	c := newTestCoordinator(t, "warm", begin)
	if err := c.CheckIdle(context.Background()); err != nil {
		t.Fatal(err)
	}
	begin.call(t, 0).done <- errors.New("members in mixed states")
	waitPhase(t, c, "unavailable")
	if got := request(c, "wake", ""); got.Phase != "unavailable" || got.Handle != "" || begin.count() != 1 {
		t.Fatalf("unavailable must not wake: %+v", got)
	}
}

func TestWakeDuringStoppingIsQueuedBehindTheStop(t *testing.T) {
	begin := &fakeBegin{}
	c := newTestCoordinator(t, "warm", begin)
	if err := c.CheckIdle(context.Background()); err != nil {
		t.Fatal(err)
	}
	queued := request(c, "wake", "")
	if queued.Phase != "stopping" || queued.Handle == "" {
		t.Fatalf("wake while stopping: %+v", queued)
	}
	if again := request(c, "wake", ""); again.Handle != queued.Handle {
		t.Fatalf("one wake intent per stop, got %q and %q", queued.Handle, again.Handle)
	}
	if got := request(c, "status", queued.Handle); got.Phase != "stopping" {
		t.Fatalf("status while stopping: %+v", got)
	}

	begin.call(t, 0).done <- nil
	wake := begin.call(t, 1)
	if wake.action != Wake || wake.id != queued.Handle {
		t.Fatalf("queued wake began as %s %s", wake.action, wake.id)
	}
	waitPhase(t, c, "starting")
	wake.done <- nil
	waitPhase(t, c, "warm")
	if got := request(c, "status", queued.Handle); got.Phase != "warm" {
		t.Fatalf("status after wake: %+v", got)
	}
}

func TestQueuedWakeAfterARolledBackStopReloads(t *testing.T) {
	begin := &fakeBegin{}
	c := newTestCoordinator(t, "warm", begin)
	if err := c.CheckIdle(context.Background()); err != nil {
		t.Fatal(err)
	}
	queued := request(c, "wake", "")
	begin.call(t, 0).done <- ErrUnchanged
	waitPhase(t, c, "warm")
	if got := request(c, "status", queued.Handle); got.Phase != "warm" || begin.count() != 1 {
		t.Fatalf("status %+v after %d transitions", got, begin.count())
	}
}

func TestWakeWhileWarmReturnsAReloadHandle(t *testing.T) {
	begin := &fakeBegin{}
	c := newTestCoordinator(t, "warm", begin)
	got := request(c, "wake", "")
	if got.Phase != "warm" || got.Handle == "" || begin.count() != 0 {
		t.Fatalf("wake while warm: %+v", got)
	}
	if status := request(c, "status", got.Handle); status.Phase != "warm" {
		t.Fatalf("status: %+v", status)
	}
}

func TestLostCompletionTimesOut(t *testing.T) {
	begin := &fakeBegin{}
	c := newTestCoordinator(t, "warm", begin)
	c.timeout = 20 * time.Millisecond
	if err := c.CheckIdle(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitPhase(t, c, "unavailable")
}
