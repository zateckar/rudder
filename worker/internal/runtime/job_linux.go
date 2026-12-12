package runtime

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"time"
)

const (
	JobTimeout      = 5 * time.Minute
	dispatchTimeout = 10 * time.Second
)

// Dispatch submits only an already-staged receipt. The unit may run after the
// caller disconnects, so the job still has to claim the receipt before acting.
// A failed submission is not proof that systemd did not accept the request.
func (j *Journal) Dispatch(ctx context.Context, binary string, staged Receipt) error {
	if !filepath.IsAbs(binary) || staged.Phase != Staged || staged.BootID != j.bootID {
		return ErrStale
	}
	current, err := j.Receipt(ctx, staged.Operation.Generation)
	if err != nil {
		return err
	}
	if current.BootID != staged.BootID || !reflect.DeepEqual(current.Operation, staged.Operation) || current.Phase == Revoked {
		return ErrStale
	}
	if current.Phase != Staged {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, dispatchTimeout)
	defer cancel()
	// The unit is deliberately not sandboxed. A wake runs `podman start`, and the
	// conmon and runc it forks carry this unit's mount namespace, seccomp filter,
	// NoNewPrivileges flag and capability bounding set into the containers they
	// start. ProtectSystem, ProtectHome or PrivateTmp would hide or freeze bind
	// mount sources, RestrictNamespaces would stop runc, MemoryDenyWriteExecute
	// would crash JIT runtimes, and a capability bound would strip capabilities
	// the application was deployed with. A container woken here must be the same
	// as one started by the boot unit. The job's input is constrained instead:
	// it acts only on a receipt it claims from this private journal.
	cmd := exec.CommandContext(ctx, "/usr/bin/systemd-run", "--no-block", "--collect",
		"--unit="+staged.Unit(), "--property=Type=exec", "--property=KillMode=control-group",
		"--property=RuntimeMaxSec=330", "--property=TimeoutStopSec=10", binary, "run-job", j.dir,
		staged.Operation.Generation, staged.Operation.ID)
	if err := cmd.Run(); err != nil {
		if ctx.Err() == nil {
			// systemd rejects a second creation of the same unit. It is also
			// possible for that unit to have finished and disappeared already.
			data, showErr := exec.CommandContext(ctx, "/usr/bin/systemctl", "show", "--value",
				"--property=LoadState", staged.Unit()).Output()
			if showErr == nil && strings.TrimSpace(string(data)) == "loaded" {
				return nil
			}
			latest, readErr := j.Receipt(ctx, staged.Operation.Generation)
			if readErr == nil && reflect.DeepEqual(latest.Operation, staged.Operation) &&
				(latest.Phase == Issued || latest.Phase == Terminal) {
				return nil
			}
		}
		return fmt.Errorf("dispatch outcome unknown: %w", err)
	}
	return nil
}

// RunJob claims the durable authorization before invoking the executor. Its
// completion receipt is written with a separate deadline so cancellation of
// the bounded command cannot cancel persistence of its outcome.
func (j *Journal) RunJob(ctx context.Context, generation, operation string, execute func(context.Context, Operation) Outcome) (Outcome, error) {
	if execute == nil {
		return Outcome{}, errors.New("runtime executor is required")
	}
	claimCtx, cancelClaim := context.WithTimeout(ctx, dispatchTimeout)
	issued, err := j.Claim(claimCtx, generation, operation)
	cancelClaim()
	if err != nil {
		return Outcome{}, err
	}
	workCtx, cancelWork := context.WithTimeout(ctx, JobTimeout)
	outcome := execute(workCtx, issued.Operation)
	cancelWork()
	finishCtx, cancelFinish := context.WithTimeout(context.WithoutCancel(ctx), dispatchTimeout)
	defer cancelFinish()
	return outcome, j.Finish(finishCtx, issued, outcome)
}
