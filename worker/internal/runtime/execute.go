package runtime

import (
	"context"
	"slices"
	"strings"
	"time"
)

// SleepMarker is the boot intent a member carries while it may be stopped for
// idleness. The boot unit starts only members marked "running", so a sleeping
// app stays asleep across a reboot until a request wakes it. "stopped" is
// operator intent: a job refuses such a member instead of overriding it.
//
// The control plane writes SleepMarker for every member before a sleep, keeps
// it through a wake, and restores "running" once the members are verified
// running again, including after a sleep that was rolled back.
const SleepMarker = "sleeping"

// rollbackBudget fits inside the job unit's RuntimeMaxSec together with
// JobTimeout and receipt persistence. A rollback cut short is reported uncertain.
const rollbackBudget = 15 * time.Second

// Podman is the narrow set of host operations a runtime job performs.
type Podman interface {
	// Marker returns the member's persisted boot intent.
	Marker(id string) (string, error)
	// Managed confirms the exact container exists and is Rudder-managed.
	Managed(ctx context.Context, id string) bool
	Start(ctx context.Context, id string) error
	Stop(ctx context.Context, id string) error
}

// Execute applies one operation to its members in start order (wake) or the
// reverse (sleep). Every member is checked before anything is mutated. If a
// member fails, the members already changed, and the failed one, are reversed
// so the workload returns to its previous state.
func Execute(ctx context.Context, op Operation, podman Podman) Outcome {
	for _, id := range op.Members {
		marker, err := podman.Marker(id)
		if err != nil || strings.TrimSpace(marker) != SleepMarker || !podman.Managed(ctx, id) {
			return Outcome{Failed: id}
		}
	}
	forward, undo := podman.Start, podman.Stop
	order := slices.Clone(op.Members)
	if op.Action == Sleep {
		forward, undo = podman.Stop, podman.Start
		slices.Reverse(order)
	}
	var outcome Outcome
	for _, id := range order {
		if err := forward(ctx, id); err != nil {
			outcome.Failed = id
			// The failed command may have taken effect before reporting an error.
			outcome.RolledBack = rollBack(ctx, undo, append(slices.Clone(outcome.Succeeded), id))
			outcome.Uncertain = !outcome.RolledBack
			return outcome
		}
		outcome.Succeeded = append(outcome.Succeeded, id)
	}
	return outcome
}

// rollBack undoes touched members most recent first, so dependents stop before
// their dependencies and start after them. It continues past a failure so as
// much as possible is restored, and runs even if the job deadline has passed.
func rollBack(ctx context.Context, undo func(context.Context, string) error, touched []string) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), rollbackBudget)
	defer cancel()
	restored := true
	for i := len(touched) - 1; i >= 0; i-- {
		if err := undo(ctx, touched[i]); err != nil {
			restored = false
		}
	}
	return restored
}
