package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"rudder.dev/worker/internal/runtime"
)

const (
	podman    = "/usr/bin/podman"
	intentDir = "/var/lib/rudder/runtime-intent"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "protocol-version" {
		fmt.Println("1")
		return
	}
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

func run(args []string) error {
	if len(args) != 4 || args[0] != "run-job" || os.Geteuid() != 0 {
		return errors.New("runtime jobs must be staged by the root worker service")
	}
	boot, err := runtime.BootID()
	if err != nil {
		return err
	}
	journal, err := runtime.OpenJournal(args[1], boot)
	if err != nil {
		return err
	}
	outcome, err := journal.RunJob(context.Background(), args[2], args[3], execute)
	if err != nil {
		return err
	}
	if outcome.Failed != "" {
		return errors.New("worker runtime mutation failed")
	}
	return nil
}

func execute(ctx context.Context, op runtime.Operation) runtime.Outcome {
	return runtime.Execute(ctx, op, hostPodman{})
}

type hostPodman struct{}

func (hostPodman) Marker(id string) (string, error) {
	data, err := os.ReadFile(filepath.Join(intentDir, id))
	return string(data), err
}

func (hostPodman) Managed(ctx context.Context, id string) bool {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	data, err := exec.CommandContext(ctx, podman, "--remote=false", "container", "inspect", "--format",
		`{{ .Id }}:{{ index .Config.Labels "rudder.managed" }}`, id).Output()
	return err == nil && strings.TrimSpace(string(data)) == id+":true"
}

// Both commands are idempotent in Podman: starting a running container and
// stopping an exited one succeed, which is what makes rollback safe to repeat.
func (hostPodman) Start(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, podman, "--remote=false", "start", id).Run()
}

func (hostPodman) Stop(ctx context.Context, id string) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, podman, "--remote=false", "stop", "--time", "30", id).Run()
}
