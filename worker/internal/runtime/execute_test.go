package runtime

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
)

type fakePodman struct {
	markers   map[string]string
	unmanaged map[string]bool
	fail      map[string]bool // "start:<id>" or "stop:<id>"
	calls     []string
}

func (f *fakePodman) Marker(id string) (string, error) {
	marker, ok := f.markers[id]
	if !ok {
		return "", errors.New("no marker")
	}
	return marker, nil
}

func (f *fakePodman) Managed(_ context.Context, id string) bool { return !f.unmanaged[id] }

func (f *fakePodman) run(ctx context.Context, verb, id string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	f.calls = append(f.calls, verb+":"+id[:1])
	if f.fail[verb+":"+id] {
		return errors.New(verb + " failed")
	}
	return nil
}

func (f *fakePodman) Start(ctx context.Context, id string) error { return f.run(ctx, "start", id) }
func (f *fakePodman) Stop(ctx context.Context, id string) error  { return f.run(ctx, "stop", id) }

var memberA, memberB, memberC = strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)

func sleepingPodman() *fakePodman {
	return &fakePodman{markers: map[string]string{
		memberA: SleepMarker + "\n", memberB: SleepMarker, memberC: SleepMarker,
	}, unmanaged: map[string]bool{}, fail: map[string]bool{}}
}

func operation(action Action) Operation {
	return Operation{Action: action, Members: []string{memberA, memberB, memberC}}
}

func TestExecuteFollowsStartOrder(t *testing.T) {
	podman := sleepingPodman()
	if got := Execute(context.Background(), operation(Wake), podman); got.Failed != "" || len(got.Succeeded) != 3 {
		t.Fatalf("wake: %+v", got)
	}
	if got := Execute(context.Background(), operation(Sleep), podman); got.Failed != "" {
		t.Fatalf("sleep: %+v", got)
	}
	want := []string{"start:a", "start:b", "start:c", "stop:c", "stop:b", "stop:a"}
	if !slices.Equal(podman.calls, want) {
		t.Fatalf("calls %v, want %v", podman.calls, want)
	}
}

func TestExecuteRefusesOperatorStoppedOrUnmanagedMembers(t *testing.T) {
	for name, prepare := range map[string]func(*fakePodman){
		"operator stop": func(p *fakePodman) { p.markers[memberB] = "stopped" },
		"boot running":  func(p *fakePodman) { p.markers[memberB] = "running" },
		"no marker":     func(p *fakePodman) { delete(p.markers, memberB) },
		"unmanaged":     func(p *fakePodman) { p.unmanaged[memberB] = true },
	} {
		podman := sleepingPodman()
		prepare(podman)
		got := Execute(context.Background(), operation(Wake), podman)
		if got.Failed != memberB || got.Uncertain || !got.Unchanged() || len(podman.calls) != 0 {
			t.Fatalf("%s: outcome %+v, calls %v", name, got, podman.calls)
		}
	}
}

func TestExecuteRollsBackAPartialWake(t *testing.T) {
	podman := sleepingPodman()
	podman.fail["start:"+memberC] = true
	got := Execute(context.Background(), operation(Wake), podman)
	if got.Failed != memberC || !got.RolledBack || !got.Unchanged() {
		t.Fatalf("outcome %+v", got)
	}
	want := []string{"start:a", "start:b", "start:c", "stop:c", "stop:b", "stop:a"}
	if !slices.Equal(podman.calls, want) {
		t.Fatalf("calls %v, want %v", podman.calls, want)
	}
}

func TestExecuteRollsBackAPartialSleepAndReportsFailedRollback(t *testing.T) {
	podman := sleepingPodman()
	podman.fail["stop:"+memberB] = true
	got := Execute(context.Background(), operation(Sleep), podman)
	want := []string{"stop:c", "stop:b", "start:b", "start:c"}
	if got.Failed != memberB || !got.Unchanged() || !slices.Equal(podman.calls, want) {
		t.Fatalf("outcome %+v, calls %v", got, podman.calls)
	}

	podman = sleepingPodman()
	podman.fail["stop:"+memberB] = true
	podman.fail["start:"+memberB] = true
	got = Execute(context.Background(), operation(Sleep), podman)
	if !got.Uncertain || got.RolledBack || got.Unchanged() {
		t.Fatalf("failed rollback must be uncertain: %+v", got)
	}
	// The remaining member is still restored.
	if podman.calls[len(podman.calls)-1] != "start:c" {
		t.Fatalf("calls %v", podman.calls)
	}
}

func TestExecuteRollsBackAfterTheJobDeadline(t *testing.T) {
	podman := sleepingPodman()
	ctx, cancel := context.WithCancel(context.Background())
	podman.fail["start:"+memberB] = true
	wrapped := &cancellingPodman{fakePodman: podman, cancelAfter: "start:" + memberB, cancel: cancel}
	got := Execute(ctx, operation(Wake), wrapped)
	if !got.Unchanged() || !slices.Equal(podman.calls, []string{"start:a", "start:b", "stop:b", "stop:a"}) {
		t.Fatalf("outcome %+v, calls %v", got, podman.calls)
	}
}

// cancellingPodman cancels the job context when the named command fails,
// as an expiring JobTimeout would.
type cancellingPodman struct {
	*fakePodman
	cancelAfter string
	cancel      context.CancelFunc
}

func (c *cancellingPodman) Start(ctx context.Context, id string) error {
	err := c.fakePodman.Start(ctx, id)
	if "start:"+id == c.cancelAfter {
		c.cancel()
	}
	return err
}
