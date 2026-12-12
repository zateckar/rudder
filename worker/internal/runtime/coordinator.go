package runtime

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"maps"
	"sync"
	"time"
)

// ErrUnchanged marks a transition that failed while the workload is known to
// be in its previous state: nothing was staged, or the job rolled back every
// member it touched (Outcome.Unchanged). The coordinator returns to the
// previous phase. Any other error, including an ambiguous dispatch, closes
// admission until trusted recovery installs a reconciled coordinator.
var ErrUnchanged = errors.New("runtime transition left the workload unchanged")

// BeginTransition authorizes and durably stages one operation. The result must
// include worker-side completion and, for a wake, verified backend readiness.
// The completion channel must be buffered, because the coordinator stops
// reading it after transitionTimeout.
type BeginTransition func(context.Context, Action, string) (<-chan error, error)

const (
	// transitionTimeout covers the job deadline, rollback and receipt
	// persistence. Past it the outcome is unknown and admission stays closed.
	transitionTimeout = 7 * time.Minute
	// queuedWakeTimeout bounds staging a wake that was requested while stopping.
	queuedWakeTimeout = 3 * time.Second
)

// Coordinator owns admission for one installed generation and registered proxy session.
// A replacement coordinator must reconcile the worker journal before accepting traffic.
type Coordinator struct {
	mu           sync.Mutex
	generation   string
	session      string
	routes       map[string]bool
	idle         time.Duration
	timeout      time.Duration
	begin        BeginTransition
	phase        string
	handle       string
	queuedWake   string
	active       int
	lastActivity time.Time
}

// NewCoordinator accepts the initial state established by trusted worker recovery.
// Disabled routes are retained in routes so a manually stopped service cannot wake siblings.
func NewCoordinator(generation, session string, routes map[string]bool, idle time.Duration, initialPhase string, begin BeginTransition) (*Coordinator, error) {
	if !uuidPattern.MatchString(generation) || !uuidPattern.MatchString(session) || idle <= 0 || len(routes) == 0 || begin == nil {
		return nil, errors.New("invalid runtime coordinator configuration")
	}
	if initialPhase != "warm" && initialPhase != "sleeping" && initialPhase != "unavailable" {
		return nil, errors.New("runtime recovery must establish a stable initial phase")
	}
	return &Coordinator{generation: generation, session: session, routes: maps.Clone(routes), idle: idle,
		timeout: transitionTimeout, begin: begin, phase: initialPhase, lastActivity: time.Now()}, nil
}

// CheckIdle is called by the worker scheduler. The same lock covers new leases
// and the idle decision, so a stream cannot be admitted between check and stop.
func (c *Coordinator) CheckIdle(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.phase != "warm" || c.active != 0 || time.Since(c.lastActivity) < c.idle {
		return nil
	}
	operation, err := newOperationID()
	if err != nil {
		return err
	}
	return c.start(ctx, Sleep, operation)
}

// Phase reports lifecycle state without registering visitor activity.
func (c *Coordinator) Phase() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.phase
}

func (c *Coordinator) Handle(ctx context.Context, req AdmissionRequest) (AdmissionResponse, func(), error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if req.Generation != c.generation || req.Session != c.session || !c.routes[req.Route] {
		return AdmissionResponse{Phase: "unavailable"}, nil, nil
	}
	switch req.Type {
	case "admit":
		if c.phase != "warm" {
			return AdmissionResponse{Phase: c.phase}, nil, nil
		}
		c.active++
		var released sync.Once
		return AdmissionResponse{Phase: "warm"}, func() { released.Do(c.release) }, nil
	case "wake":
		switch c.phase {
		case "sleeping":
			operation, err := newOperationID()
			if err != nil {
				return AdmissionResponse{}, nil, err
			}
			if err := c.start(ctx, Wake, operation); err != nil {
				return AdmissionResponse{}, nil, err
			}
		case "stopping":
			// One wake intent, started as soon as the stop resolves. Its handle
			// lets the loading page follow the stop and the wake that follows.
			if c.queuedWake == "" {
				operation, err := newOperationID()
				if err != nil {
					return AdmissionResponse{}, nil, err
				}
				c.queuedWake = operation
				c.handle = operation
			}
		case "warm":
			// Woken between the caller's admit and wake. A handle lets its
			// loading page reload at once instead of reporting a failure.
			if c.handle == "" {
				operation, err := newOperationID()
				if err != nil {
					return AdmissionResponse{}, nil, err
				}
				c.handle = operation
			}
		}
		return AdmissionResponse{Phase: c.phase, Handle: c.handle}, nil, nil
	case "status":
		if c.handle == "" || req.Handle != c.handle {
			return AdmissionResponse{Phase: "unavailable"}, nil, nil
		}
		return AdmissionResponse{Phase: c.phase, Handle: c.handle}, nil, nil
	default:
		return AdmissionResponse{}, nil, errors.New("invalid runtime admission request")
	}
}

func (c *Coordinator) release() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.active--
	c.lastActivity = time.Now()
}

func newOperationID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:]), nil
}

// start runs with the admission guard held. begin must only stage the operation
// and return its completion channel. It cannot synchronously invoke the coordinator.
func (c *Coordinator) start(ctx context.Context, action Action, operation string) error {
	previous := c.phase
	c.handle = ""
	c.phase = "stopping"
	if action == Wake {
		c.phase = "starting"
	}
	done, err := c.begin(ctx, action, operation)
	if err != nil || done == nil {
		if err == nil {
			err = errors.New("worker did not acknowledge transition")
		}
		c.settle(previous, err)
		return err
	}
	if action == Wake {
		c.handle = operation
	}
	go c.complete(action, previous, done, c.timeout)
	return nil
}

// settle applies a failed transition. An unchanged workload returns to its
// previous phase, and a failed idle stop waits a full idle period to retry.
// The failed wake's handle is withdrawn so its loading page stops polling.
func (c *Coordinator) settle(previous string, err error) {
	c.handle = ""
	if errors.Is(err, ErrUnchanged) {
		c.phase = previous
		c.lastActivity = time.Now()
		return
	}
	c.phase = "unavailable"
}

func (c *Coordinator) complete(action Action, previous string, done <-chan error, timeout time.Duration) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	var err error
	select {
	case result, ok := <-done:
		err = result
		if !ok {
			err = errors.New("runtime transition completion was lost")
		}
	case <-timer.C:
		err = errors.New("runtime transition did not complete in time")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	queued := c.queuedWake
	c.queuedWake = ""
	switch {
	case err != nil:
		c.settle(previous, err)
	case action == Sleep:
		c.phase = "sleeping"
	default:
		c.phase = "warm"
		c.lastActivity = time.Now()
	}
	if queued == "" {
		return
	}
	switch c.phase {
	case "sleeping":
		ctx, cancel := context.WithTimeout(context.Background(), queuedWakeTimeout)
		defer cancel()
		// A failure is reflected in the phase, which the loading page polls.
		_ = c.start(ctx, Wake, queued)
	case "warm":
		// The stop was rolled back. The waiting page can reload.
		c.handle = queued
	}
}
