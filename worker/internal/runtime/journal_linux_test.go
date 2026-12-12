package runtime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	firstBoot     = "10000000-0000-4000-8000-000000000001"
	secondBoot    = "10000000-0000-4000-8000-000000000002"
	generationID  = "20000000-0000-4000-8000-000000000001"
	firstSession  = "30000000-0000-4000-8000-000000000001"
	secondSession = "30000000-0000-4000-8000-000000000002"
	attemptID     = "40000000-0000-4000-8000-000000000001"
	operationID   = "50000000-0000-4000-8000-000000000001"
)

func journalFixture(t *testing.T) (*Journal, Operation) {
	t.Helper()
	ctx := context.Background()
	j, err := OpenJournal(filepath.Join(t.TempDir(), "runtime"), firstBoot)
	if err != nil {
		t.Fatal(err)
	}
	members := []string{strings.Repeat("a", 64), strings.Repeat("b", 64)}
	if err := j.InstallGeneration(ctx, Generation{ID: generationID, Members: members}); err != nil {
		t.Fatal(err)
	}
	if err := j.RegisterSession(ctx, generationID, "", firstSession); err != nil {
		t.Fatal(err)
	}
	if err := j.CloseGate(ctx, generationID, firstSession, attemptID); err != nil {
		t.Fatal(err)
	}
	return j, Operation{
		ID: operationID, Generation: generationID, Session: firstSession, Attempt: attemptID,
		Revision: 1, Action: Sleep, Members: members,
	}
}

func TestOpenRemovesOnlyAbandonedTempFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "runtime")
	if _, err := OpenJournal(dir, firstBoot); err != nil {
		t.Fatal(err)
	}
	abandoned := filepath.Join(dir, ".runtime-abandoned")
	inFlight := filepath.Join(dir, ".runtime-in-flight")
	record := filepath.Join(dir, "record")
	for _, path := range []string{abandoned, inFlight, record} {
		if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-2 * abandonedTempAge)
	for _, path := range []string{abandoned, record} {
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := OpenJournal(dir, firstBoot); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(abandoned); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("abandoned temp file survived: %v", err)
	}
	for _, path := range []string{inFlight, record} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("%s was removed: %v", filepath.Base(path), err)
		}
	}
}

func TestStagedDispatchRevokedByReplacementProxy(t *testing.T) {
	ctx := context.Background()
	j, op := journalFixture(t)
	staged, err := j.Stage(ctx, op)
	if err != nil || staged.Phase != Staged || !strings.Contains(staged.Unit(), firstBoot) {
		t.Fatalf("stage: %+v, %v", staged, err)
	}
	if err := j.RegisterSession(ctx, op.Generation, op.Session, secondSession); err != nil {
		t.Fatal(err)
	}
	if err := j.RegisterSession(ctx, op.Generation, "", op.Session); !errors.Is(err, ErrStale) {
		t.Fatalf("outdated registration returned %v", err)
	}
	if _, err := j.Claim(ctx, op.Generation, op.ID); !errors.Is(err, ErrStale) {
		t.Fatalf("revoked claim returned %v", err)
	}
	if got, err := j.Stage(ctx, op); err != nil || got.Phase != Revoked {
		t.Fatalf("same operation should return its revocation receipt: %+v, %v", got, err)
	}
	if err := j.OpenGate(ctx, op.Generation, secondSession, ""); err != nil {
		t.Fatal(err)
	}
}

func TestOnlyOneJobCanClaimOperation(t *testing.T) {
	ctx := context.Background()
	first, op := journalFixture(t)
	second, err := OpenJournal(first.dir, firstBoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := first.Stage(ctx, op); err != nil {
		t.Fatal(err)
	}
	var claims atomic.Int32
	var done sync.WaitGroup
	for _, handle := range []*Journal{first, second} {
		done.Add(1)
		go func() {
			defer done.Done()
			if _, err := handle.Claim(ctx, op.Generation, op.ID); err == nil {
				claims.Add(1)
			} else if !errors.Is(err, ErrStale) {
				t.Error(err)
			}
		}()
	}
	done.Wait()
	if claims.Load() != 1 {
		t.Fatalf("claimed %d times", claims.Load())
	}
	if err := first.RegisterSession(ctx, op.Generation, op.Session, secondSession); err != nil {
		t.Fatal(err)
	}
	if err := second.OpenGate(ctx, op.Generation, secondSession, ""); !errors.Is(err, ErrFenced) {
		t.Fatalf("issued command must survive proxy replacement, got %v", err)
	}
}

func TestTerminalReceiptPersistsOnCancellationAndRemainsFenced(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	j, op := journalFixture(t)
	if _, err := j.Stage(ctx, op); err != nil {
		t.Fatal(err)
	}
	if _, err := j.RunJob(ctx, op.Generation, op.ID, func(context.Context, Operation) Outcome {
		cancel()
		return Outcome{Succeeded: op.Members[1:], Failed: op.Members[0], Uncertain: true}
	}); err != nil {
		t.Fatal(err)
	}
	mainCtx := context.Background()
	otherBoot, err := OpenJournal(j.dir, secondBoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := otherBoot.RegisterSession(mainCtx, op.Generation, "", secondSession); err != nil {
		t.Fatal(err)
	}
	got, err := otherBoot.Receipt(mainCtx, op.Generation)
	if err != nil || got.BootID != firstBoot || got.Phase != Terminal || got.Outcome == nil || !got.Outcome.Uncertain {
		t.Fatalf("lost durable receipt: %+v, %v", got, err)
	}
	if err := otherBoot.OpenGate(mainCtx, op.Generation, secondSession, ""); !errors.Is(err, ErrFenced) {
		t.Fatalf("unreconciled receipt did not retain fence: %v", err)
	}
	if err := otherBoot.Reconcile(mainCtx, got); err != nil {
		t.Fatal(err)
	}
	if err := otherBoot.OpenGate(mainCtx, op.Generation, secondSession, ""); err != nil {
		t.Fatal(err)
	}
}

func TestStageRejectsReorderedOrForeignMembers(t *testing.T) {
	ctx := context.Background()
	j, op := journalFixture(t)
	for _, members := range [][]string{
		{op.Members[1], op.Members[0]},
		{strings.Repeat("c", 64)},
	} {
		invalid := op
		invalid.Members = members
		if _, err := j.Stage(ctx, invalid); !errors.Is(err, ErrStale) {
			t.Fatalf("foreign or reordered operation returned %v", err)
		}
	}
	if _, err := j.Stage(ctx, op); err != nil {
		t.Fatal(err)
	}
}

func TestOpenedGateRejectsReplayedClose(t *testing.T) {
	ctx := context.Background()
	j, op := journalFixture(t)
	for range 2 {
		if err := j.OpenGate(ctx, op.Generation, op.Session, op.Attempt); err != nil {
			t.Fatal(err)
		}
	}
	if err := j.CloseGate(ctx, op.Generation, op.Session, op.Attempt); !errors.Is(err, ErrStale) {
		t.Fatalf("replayed close returned %v", err)
	}
	if _, err := j.Stage(ctx, op); !errors.Is(err, ErrStale) {
		t.Fatalf("delayed dispatch after gate reopening returned %v", err)
	}
}
