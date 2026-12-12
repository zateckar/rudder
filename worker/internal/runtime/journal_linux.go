package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"time"
)

var (
	ErrStale   = errors.New("stale runtime operation or admission session")
	ErrFenced  = errors.New("runtime mutation awaiting reconciliation")
	ErrMissing = errors.New("runtime generation or receipt does not exist")
)

type Phase string

const (
	Staged   Phase = "staged"
	Issued   Phase = "issued"
	Terminal Phase = "terminal"
	Revoked  Phase = "revoked"
)

// Authority installs immutable members in deployment start order. Generation
// IDs identify exact worker-local materializations, not display generation numbers.
type Generation struct {
	ID      string   `json:"id"`
	Members []string `json:"members"`
}

type Receipt struct {
	Operation  Operation `json:"operation"`
	BootID     string    `json:"bootId"`
	Phase      Phase     `json:"phase"`
	Outcome    *Outcome  `json:"outcome,omitempty"`
	Reconciled bool      `json:"reconciled,omitempty"`
}

func (r Receipt) Unit() string {
	return fmt.Sprintf("rudder-runtime-%s-%s-%s.service", r.BootID, r.Operation.Generation, r.Operation.ID)
}

type gate struct {
	Session string `json:"session"`
	Attempt string `json:"attempt,omitempty"`
	BootID  string `json:"bootId"`
	Closed  bool   `json:"closed"`
}

type GateSnapshot struct {
	Session string
	Attempt string
	Open    bool
}

type state struct {
	Generation Generation `json:"generation"`
	Gate       gate       `json:"gate"`
	Receipt    *Receipt   `json:"receipt,omitempty"`
}

type Journal struct {
	dir    string
	bootID string
}

func BootID() (string, error) {
	data, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(data))
	if !uuidPattern.MatchString(id) {
		return "", errors.New("invalid worker boot identity")
	}
	return id, nil
}

func OpenJournal(dir, bootID string) (*Journal, error) {
	if !filepath.IsAbs(dir) || !uuidPattern.MatchString(bootID) {
		return nil, errors.New("runtime journal requires an absolute state directory and boot UUID")
	}
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return nil, errors.New("runtime journal directory must be private and owned by the runner")
	}
	parent, err := os.Open(filepath.Dir(dir))
	if err != nil {
		return nil, err
	}
	if err := errors.Join(parent.Sync(), parent.Close()); err != nil {
		return nil, err
	}
	removeAbandonedTemps(dir, time.Now())
	return &Journal{dir: dir, bootID: bootID}, nil
}

// abandonedTempAge is far beyond any single write, so a temp file this old
// belongs to a writer that died between creating and renaming it.
const abandonedTempAge = time.Hour

// removeAbandonedTemps deletes temp files that writeState left behind when its
// process died mid-write; they are never read, only accumulate. Recent ones are
// kept because another process may be writing through the same directory now.
// Best effort: a file that cannot be removed is tried again at the next open.
func removeAbandonedTemps(dir string, now time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), ".runtime-") || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) < abandonedTempAge {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}

func (j *Journal) InstallGeneration(ctx context.Context, generation Generation) error {
	if !validMembers(generation.Members) {
		return errors.New("invalid runtime generation members")
	}
	return j.update(ctx, generation.ID, func(s *state) (bool, error) {
		if s.Generation.ID != "" {
			if !reflect.DeepEqual(s.Generation, generation) {
				return false, ErrStale
			}
			return false, nil
		}
		s.Generation = generation
		return true, nil
	})
}

// RegisterSession revokes an unclaimed dispatch for the old session. Issued
// work survives the revoke, and the replacement gate starts closed.
func (j *Journal) RegisterSession(ctx context.Context, generation, previous, session string) error {
	if !uuidPattern.MatchString(session) {
		return errors.New("invalid runtime session UUID")
	}
	return j.update(ctx, generation, func(s *state) (bool, error) {
		if s.Generation.ID == "" {
			return false, ErrMissing
		}
		if s.Gate.BootID == j.bootID && s.Gate.Session == session {
			return false, nil
		}
		current := ""
		if s.Gate.BootID == j.bootID {
			current = s.Gate.Session
		}
		if previous != current {
			return false, ErrStale
		}
		if s.Receipt != nil && s.Receipt.Phase == Staged {
			s.Receipt.Phase = Revoked
		}
		s.Gate = gate{Session: session, BootID: j.bootID, Closed: true}
		return true, nil
	})
}

// Gate reads the current boot's admission fence for restart reconciliation.
// An older boot's gate never permits traffic or authorizes a new command.
func (j *Journal) Gate(ctx context.Context, generation string) (GateSnapshot, error) {
	var snapshot GateSnapshot
	err := j.update(ctx, generation, func(s *state) (bool, error) {
		if s.Generation.ID == "" {
			return false, ErrMissing
		}
		if s.Gate.BootID == j.bootID {
			snapshot = GateSnapshot{Session: s.Gate.Session, Attempt: s.Gate.Attempt, Open: !s.Gate.Closed}
		}
		return false, nil
	})
	return snapshot, err
}

// CloseGate may only be called by the local admission coordinator after all
// leases are gone. Repeated attempts are identified by the same UUID.
func (j *Journal) CloseGate(ctx context.Context, generation, session, attempt string) error {
	if !uuidPattern.MatchString(attempt) {
		return errors.New("invalid admission attempt UUID")
	}
	return j.update(ctx, generation, func(s *state) (bool, error) {
		if s.Gate.Session != session || s.Gate.BootID != j.bootID {
			return false, ErrStale
		}
		if s.Gate.Attempt == attempt {
			if s.Gate.Closed {
				return false, nil
			}
			return false, ErrStale
		}
		if unresolved(s.Receipt) || (s.Receipt != nil && s.Receipt.Phase == Staged) {
			return false, ErrFenced
		}
		s.Gate.Closed = true
		s.Gate.Attempt = attempt
		return true, nil
	})
}

// OpenGate revokes any staged command before admitting user traffic. The
// coordinator must also have verified workload readiness before calling it.
func (j *Journal) OpenGate(ctx context.Context, generation, session, attempt string) error {
	return j.update(ctx, generation, func(s *state) (bool, error) {
		if s.Gate.Session != session || s.Gate.BootID != j.bootID || s.Gate.Attempt != attempt {
			return false, ErrStale
		}
		if unresolved(s.Receipt) {
			return false, ErrFenced
		}
		if !s.Gate.Closed {
			return false, nil
		}
		if s.Receipt != nil && s.Receipt.Phase == Staged {
			s.Receipt.Phase = Revoked
		}
		s.Gate.Closed = false
		return true, nil
	})
}

func (j *Journal) Stage(ctx context.Context, op Operation) (Receipt, error) {
	if !uuidPattern.MatchString(op.ID) || !uuidPattern.MatchString(op.Session) || !uuidPattern.MatchString(op.Attempt) ||
		op.Revision < 1 || (op.Action != Sleep && op.Action != Wake) || !validMembers(op.Members) {
		return Receipt{}, errors.New("invalid runtime operation")
	}
	var receipt Receipt
	err := j.update(ctx, op.Generation, func(s *state) (bool, error) {
		if s.Generation.ID == "" {
			return false, ErrMissing
		}
		if current := s.Receipt; current != nil {
			if reflect.DeepEqual(current.Operation, op) {
				receipt = *current
				return false, nil
			}
			if op.Revision <= current.Operation.Revision || op.ID == current.Operation.ID {
				return false, ErrStale
			}
			if unresolved(current) || current.Phase == Staged {
				return false, ErrFenced
			}
		}
		if !j.matchesGate(s, op) || !orderedSubset(s.Generation.Members, op.Members) {
			return false, ErrStale
		}
		receipt = Receipt{Operation: op, BootID: j.bootID, Phase: Staged}
		s.Receipt = &receipt
		return true, nil
	})
	return receipt, err
}

// Claim is performed inside the supervised job process, immediately before
// command execution. A duplicate job can never claim the same operation.
func (j *Journal) Claim(ctx context.Context, generation, operation string) (Receipt, error) {
	var receipt Receipt
	err := j.update(ctx, generation, func(s *state) (bool, error) {
		current := s.Receipt
		if current == nil || current.Operation.ID != operation || current.BootID != j.bootID ||
			current.Phase != Staged || !j.matchesGate(s, current.Operation) {
			return false, ErrStale
		}
		current.Phase = Issued
		receipt = *current
		return true, nil
	})
	return receipt, err
}

func (j *Journal) Finish(ctx context.Context, issued Receipt, outcome Outcome) error {
	return j.update(ctx, issued.Operation.Generation, func(s *state) (bool, error) {
		current := s.Receipt
		if current == nil || current.BootID != j.bootID || issued.BootID != j.bootID ||
			!reflect.DeepEqual(current.Operation, issued.Operation) {
			return false, ErrStale
		}
		if current.Phase == Terminal && reflect.DeepEqual(current.Outcome, &outcome) {
			return false, nil
		}
		if issued.Phase != Issued || current.Phase != Issued {
			return false, ErrStale
		}
		current.Phase = Terminal
		current.Outcome = &outcome
		return true, nil
	})
}

func (j *Journal) Receipt(ctx context.Context, generation string) (Receipt, error) {
	var receipt Receipt
	err := j.update(ctx, generation, func(s *state) (bool, error) {
		if s.Receipt == nil {
			return false, ErrMissing
		}
		receipt = *s.Receipt
		return false, nil
	})
	return receipt, err
}

// Reconcile releases an unresolved receipt only after the caller establishes
// command containment and reconciles observed Podman state. Previous-boot
// commands cannot execute, but their effects still require inspection.
func (j *Journal) Reconcile(ctx context.Context, expected Receipt) error {
	return j.update(ctx, expected.Operation.Generation, func(s *state) (bool, error) {
		current := s.Receipt
		if current == nil || !reflect.DeepEqual(*current, expected) || !unresolved(current) {
			return false, ErrStale
		}
		current.Phase = Terminal
		current.Reconciled = true
		return true, nil
	})
}

func (j *Journal) matchesGate(s *state, op Operation) bool {
	return s.Gate.Closed && s.Gate.BootID == j.bootID && s.Gate.Session == op.Session && s.Gate.Attempt == op.Attempt
}

func unresolved(receipt *Receipt) bool {
	return receipt != nil && !receipt.Reconciled && (receipt.Phase == Issued ||
		(receipt.Phase == Terminal && receipt.Outcome != nil && receipt.Outcome.Uncertain))
}

func orderedSubset(all, selected []string) bool {
	matched := 0
	for _, member := range all {
		if member == selected[matched] {
			matched++
			if matched == len(selected) {
				return true
			}
		}
	}
	return false
}

func (j *Journal) update(ctx context.Context, generation string, change func(*state) (bool, error)) error {
	if !uuidPattern.MatchString(generation) {
		return errors.New("invalid runtime generation UUID")
	}
	lock, err := os.OpenFile(filepath.Join(j.dir, generation+".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			break
		}
		if err != syscall.EWOULDBLOCK && err != syscall.EINTR {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
	path := filepath.Join(j.dir, generation+".json")
	var s state
	if err := readState(path, &s); err != nil {
		return err
	}
	changed, err := change(&s)
	if err != nil || !changed {
		return err
	}
	return writeState(j.dir, path, s)
}

func readState(path string, s *state) error {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 256*1024+1))
	if err != nil {
		return err
	}
	if len(data) > 256*1024 {
		return errors.New("runtime journal record is too large")
	}
	return json.Unmarshal(data, s)
}

func writeState(dir, path string, s state) error {
	f, err := os.CreateTemp(dir, ".runtime-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	writeErr := json.NewEncoder(f).Encode(s)
	if writeErr == nil {
		writeErr = f.Sync()
	}
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	directory, err := os.Open(dir)
	if err != nil {
		return err
	}
	return errors.Join(directory.Sync(), directory.Close())
}
