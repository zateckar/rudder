package integration

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"rudder.dev/worker/internal/proxy"
	"rudder.dev/worker/internal/runtime"
)

const markerDirectory = "/var/lib/rudder/runtime-intent"

type fixture struct {
	Type    string
	Network string
	Plan    struct {
		Containers []struct {
			Name       string
			Image      string
			Command    []string
			Entrypoint []string
			Env        []string
			Aliases    []string
			Ports      map[string][]struct{ HostPort string }
			Routes     []struct{ HostPort int }
		}
	}
}

func TestPodmanWakeAndLoading(t *testing.T) {
	fixturesPath := os.Getenv("RUDDER_ISOLATED_WORKER_FIXTURES")
	runner := os.Getenv("RUDDER_ISOLATED_WORKER_RUNNER")
	if fixturesPath == "" || runner == "" {
		t.Skip("requires an isolated Podman worker, generated fixtures and runner binary")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("this test must run inside a disposable worker container")
	}
	data, err := os.ReadFile(fixturesPath)
	if err != nil {
		t.Fatal(err)
	}
	var input struct{ Fixtures []fixture }
	if err := json.Unmarshal(data, &input); err != nil || len(input.Fixtures) != 3 {
		t.Fatalf("expected all three Rudder planner fixtures: %v", err)
	}
	for index, app := range input.Fixtures {
		t.Run(app.Type, func(t *testing.T) {
			verifyApplication(t, index, app, runner)
		})
	}
}

func verifyApplication(t *testing.T, index int, app fixture, runner string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	network := fmt.Sprintf("rudder-wake-e2e-%d-%d", os.Getpid(), index)
	podman(t, "network", "create", network)
	t.Cleanup(func() { podman(t, "network", "rm", network) })
	var members []string
	var upstreams []string
	for _, member := range app.Plan.Containers {
		args := []string{"create", "--pull=never", "--cgroups=disabled", "--label", "rudder.managed=true", "--network", network}
		for _, alias := range member.Aliases {
			args = append(args, "--network-alias", alias)
		}
		for _, value := range member.Env {
			args = append(args, "--env", value)
		}
		for containerPort, bindings := range member.Ports {
			for _, binding := range bindings {
				args = append(args, "--publish", "127.0.0.1:"+binding.HostPort+":"+containerPort)
			}
		}
		if len(member.Entrypoint) > 0 {
			entrypoint, _ := json.Marshal(member.Entrypoint)
			args = append(args, "--entrypoint", string(entrypoint))
		}
		args = append(args, member.Image)
		id := podman(t, append(args, member.Command...)...)
		t.Cleanup(func() {
			podman(t, "rm", "--force", id)
			_ = os.Remove(filepath.Join(markerDirectory, id))
		})
		members = append(members, id)
		podman(t, "start", id)
		for _, route := range member.Routes {
			upstreams = append(upstreams, fmt.Sprintf("http://127.0.0.1:%d", route.HostPort))
		}
	}
	if len(upstreams) == 0 || len(members) == 0 || (app.Type != "single" && len(members) < 2) {
		t.Fatalf("unexpected fixture: %d members and %d upstreams", len(members), len(upstreams))
	}
	if err := os.MkdirAll(markerDirectory, 0700); err != nil {
		t.Fatal(err)
	}
	for _, id := range members {
		if err := os.WriteFile(filepath.Join(markerDirectory, id), []byte(runtime.SleepMarker+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, upstream := range upstreams {
		if err := ready(upstream); err != nil {
			for _, id := range members {
				t.Logf("fixture %s: %s", id, podman(t, "logs", id))
			}
			t.Fatal(err)
		}
	}
	boot, err := runtime.BootID()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "journal")
	journal, err := runtime.OpenJournal(dir, boot)
	if err != nil {
		t.Fatal(err)
	}
	generation := testID(index, 1)
	socket := filepath.Join(t.TempDir(), "runtime.sock")
	gate, err := proxy.NewUnixGate(socket)
	if err != nil {
		t.Fatal(err)
	}
	session := gate.Session()
	if err := journal.InstallGeneration(ctx, runtime.Generation{ID: generation, Members: members}); err != nil {
		t.Fatal(err)
	}
	if err := journal.RegisterSession(ctx, generation, "", session); err != nil {
		t.Fatal(err)
	}
	if err := journal.OpenGate(ctx, generation, session, ""); err != nil {
		t.Fatal(err)
	}
	runOperation := func(action runtime.Action, id string) error {
		jobCtx, stop := context.WithTimeout(ctx, 25*time.Second)
		defer stop()
		output, err := exec.CommandContext(jobCtx, runner, "run-job", dir, generation, id).CombinedOutput()
		if err != nil {
			return fmt.Errorf("worker job %s: %w (%s)", action, err, output)
		}
		receipt, err := journal.Receipt(ctx, generation)
		if err != nil || receipt.Phase != runtime.Terminal || receipt.Outcome == nil || len(receipt.Outcome.Succeeded) != len(members) {
			return fmt.Errorf("worker job %s did not record a complete terminal receipt: %v", action, err)
		}
		if action == runtime.Wake {
			for _, upstream := range upstreams {
				if err := ready(upstream); err != nil {
					return err
				}
			}
			return journal.OpenGate(ctx, generation, session, id)
		}
		return nil
	}
	routes := &proxy.Routes{}
	entries := make(map[string]any)
	enabled := make(map[string]bool)
	for index, upstream := range upstreams {
		id := fmt.Sprintf("fixture-%d", index)
		entries[id] = map[string]any{"generation": generation, "upstreams": []string{upstream}}
		enabled[id] = true
	}
	manifest, _ := json.Marshal(map[string]any{"version": 1, "routes": entries})
	if err := routes.Load(manifest); err != nil {
		t.Fatal(err)
	}
	const idle = 150 * time.Millisecond
	var revision int64
	jobErrors := make(chan error, 2)
	// The fixture supplies authorization and starts the same job executable that
	// systemd runs on a provisioned worker. Everything after staging is real Podman.
	coordinator, err := runtime.NewCoordinator(generation, session, enabled, idle, "warm", func(stageCtx context.Context, action runtime.Action, id string) (<-chan error, error) {
		if err := journal.CloseGate(stageCtx, generation, session, id); err != nil {
			return nil, err
		}
		revision++
		if _, err := journal.Stage(stageCtx, runtime.Operation{ID: id, Generation: generation, Session: session,
			Attempt: id, Action: action, Revision: revision, Members: members}); err != nil {
			return nil, err
		}
		done := make(chan error, 1)
		go func() {
			if action == runtime.Wake {
				time.Sleep(250 * time.Millisecond)
			}
			err := runOperation(action, id)
			if err != nil {
				jobErrors <- err
			}
			done <- err
		}()
		return done, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = runtime.ServeAdmission(ctx, listener, uint32(os.Geteuid()), coordinator.Handle) }()
	ref := proxy.RouteRef{Generation: generation, Route: "fixture-0"}
	state, release, err := gate.Admit(ctx, ref)
	if err != nil || state.Phase != proxy.Warm || release == nil {
		t.Fatalf("worker did not admit request: %s %v", state.Phase, err)
	}
	time.Sleep(idle * 2)
	if err := coordinator.CheckIdle(ctx); err != nil || revision != 0 {
		t.Fatalf("app went idle while a request was active: %v", err)
	}
	release()
	deadline := time.Now().Add(15 * time.Second)
	for {
		if err := coordinator.CheckIdle(ctx); err != nil {
			t.Fatal(err)
		}
		if coordinator.Phase() == "sleeping" {
			break
		}
		select {
		case err := <-jobErrors:
			t.Fatal(err)
		default:
		}
		if time.Now().After(deadline) {
			receipt, err := journal.Receipt(ctx, generation)
			t.Fatalf("idle sleep did not finish: phase=%s receipt=%s err=%v", coordinator.Phase(), receipt.Phase, err)
		}
		time.Sleep(idle * 2)
	}
	for _, id := range members {
		if state := podman(t, "inspect", "--format", "{{.State.Running}}", id); state != "false" {
			t.Fatalf("member %s did not stop: %s", id, state)
		}
	}
	var loadingShown, readinessPolled, browserReloaded atomic.Bool
	handler := proxy.NewHandler(routes, gate)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(proxy.RouteHeader) != "" {
			handler.ServeHTTP(w, r)
			return
		}
		// In this browser fixture, the loopback listener stands in for the
		// middleware that supplies the trusted route identity after authorization.
		if r.URL.Path != "/deep/path" || r.URL.RawQuery != "view=original" {
			http.NotFound(w, r)
			return
		}
		r.Header.Set(proxy.RouteHeader, "fixture-0")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code == 503 && strings.Contains(response.Body.String(), "Starting application") {
			loadingShown.Store(true)
		}
		if response.Code == 204 && r.Header.Get(proxy.StatusHeader) != "" {
			readinessPolled.Store(true)
		}
		if response.Code == 200 && readinessPolled.Load() && strings.Contains(response.Body.String(), app.Type) {
			browserReloaded.Store(true)
		}
		for name, values := range response.Header() {
			w.Header()[name] = values
		}
		w.WriteHeader(response.Code)
		_, _ = response.Body.WriteTo(w)
	}))
	defer server.Close()
	deepURL := server.URL + "/deep/path?view=original"
	if chrome := os.Getenv("RUDDER_TEST_CHROME"); chrome != "" {
		browserCtx, stop := context.WithTimeout(ctx, 35*time.Second)
		defer stop()
		var output bytes.Buffer
		browser := exec.CommandContext(browserCtx, chrome, "--headless", "--no-sandbox", "--disable-gpu",
			"--no-first-run", "--remote-debugging-port=0", "--user-data-dir="+t.TempDir(), deepURL+"#details")
		browser.Stdout = &output
		browser.Stderr = &output
		if err := browser.Start(); err != nil {
			t.Fatal(err)
		}
		exited := make(chan error, 1)
		go func() { exited <- browser.Wait() }()
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()
		for !browserReloaded.Load() {
			select {
			case err := <-exited:
				t.Fatalf("browser exited before reload: %v\n%s", err, output.String())
			case <-browserCtx.Done():
				<-exited
				t.Fatalf("browser wake timed out: loading=%t ready=%t\n%s", loadingShown.Load(), readinessPolled.Load(), output.String())
			case <-ticker.C:
			}
		}
		stop()
		<-exited
		if !loadingShown.Load() || !readinessPolled.Load() {
			t.Fatal("browser did not observe the loading page and readiness")
		}
		for _, id := range members {
			if state := podman(t, "inspect", "--format", "{{.State.Running}}", id); state != "true" {
				t.Fatalf("same member %s did not resume", id)
			}
		}
		return
	}
	request := func(route int, status string) (int, string) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, deepURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set(proxy.RouteHeader, fmt.Sprintf("fixture-%d", route))
		req.Header.Set("Accept", "text/html")
		req.Header.Set("Sec-Fetch-Mode", "navigate")
		req.Header.Set("Sec-Fetch-Dest", "document")
		if status != "" {
			req.Header.Set(proxy.StatusHeader, status)
		}
		response, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, string(body)
	}
	code, body := request(0, "")
	if code != 503 || !strings.Contains(body, "Starting application") {
		t.Fatalf("expected cold navigation loading screen, got %d", code)
	}
	wakeReceipt, err := journal.Receipt(ctx, generation)
	if err != nil || wakeReceipt.Operation.Action != runtime.Wake || !strings.Contains(body, wakeReceipt.Operation.ID) {
		t.Fatalf("loading page did not contain the staged wake handle: %v", err)
	}
	handle := wakeReceipt.Operation.ID
	if len(upstreams) > 1 {
		if code, body := request(1, ""); code != 503 || !strings.Contains(body, handle) {
			t.Fatalf("second service did not join the same wake: %d", code)
		}
	}
	deadline = time.Now().Add(25 * time.Second)
	for {
		code, _ := request(0, handle)
		if code == 204 {
			break
		}
		if code != 202 || time.Now().After(deadline) {
			select {
			case err := <-jobErrors:
				t.Fatalf("wake never became ready: status=%d worker=%v", code, err)
			default:
				t.Fatalf("wake never became ready: status=%d", code)
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	for index := range upstreams {
		if code, body := request(index, ""); code != 200 || !strings.Contains(body, app.Type) {
			t.Fatalf("original deep URL did not serve application: %d %q", code, body)
		}
	}
	for _, id := range members {
		if state := podman(t, "inspect", "--format", "{{.State.Running}}", id); state != "true" {
			t.Fatalf("same member %s did not resume", id)
		}
	}
}

func podman(t *testing.T, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, "/usr/bin/podman", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("Podman %s failed: %v (%s)", args[0], err, output)
	}
	return strings.TrimSpace(string(output))
}

func ready(upstream string) error {
	client := &http.Client{Timeout: 500 * time.Millisecond}
	for deadline := time.Now().Add(12 * time.Second); time.Now().Before(deadline); {
		response, err := client.Get(upstream + "/ready")
		if err == nil {
			response.Body.Close()
			if response.StatusCode == 200 {
				return nil
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("fixture never became ready at %s", upstream)
}

func testID(index, id int) string {
	return fmt.Sprintf("00000000-0000-4000-8000-%012d", index*100+id)
}
