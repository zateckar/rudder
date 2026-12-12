package proxy

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type browserGate struct {
	wakes atomic.Int32
	polls atomic.Int32
}

func (g *browserGate) Admit(context.Context, RouteRef) (Status, func(), error) {
	if g.polls.Load() >= 2 {
		return Status{Phase: Warm}, func() {}, nil
	}
	return Status{Phase: Sleeping}, nil, nil
}

func (g *browserGate) Wake(context.Context, RouteRef) (Status, error) {
	g.wakes.Add(1)
	return Status{Phase: Starting, Handle: "browser-op"}, nil
}

func (g *browserGate) Status(context.Context, RouteRef, string) (Status, error) {
	if g.polls.Add(1) == 1 {
		return Status{Phase: Starting, Handle: "browser-op"}, nil
	}
	return Status{Phase: Warm, Handle: "browser-op"}, nil
}

func TestBrowserReturnsToOriginalDeepLink(t *testing.T) {
	chrome := os.Getenv("RUDDER_TEST_CHROME")
	if chrome == "" {
		t.Skip("set RUDDER_TEST_CHROME to a Chrome executable to run the browser smoke test")
	}
	const target = "/deep%2Flink?filter=latest%20build"
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.RequestURI != target {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprint(w, `<p id="destination">Application ready</p><script>document.getElementById('destination').textContent += ' ' + location.hash;</script>`)
	}))
	defer backend.Close()
	gate := new(browserGate)
	routes, _ := fixture(t, backend.URL, &testGate{})
	handler := NewHandler(routes, gate)
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Emulate Traefik setting an internally authenticated route ID.
		r.Header.Set(RouteHeader, "app-a")
		handler.ServeHTTP(w, r)
	}))
	defer front.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, chrome, "--headless", "--disable-gpu", "--no-first-run", "--virtual-time-budget=10000", "--dump-dom", "--user-data-dir="+t.TempDir(), front.URL+target+"#details").Output()
	if err != nil {
		if failure, ok := err.(*exec.ExitError); ok {
			t.Fatalf("headless Chrome failed: %v\n%s", err, failure.Stderr)
		}
		t.Fatal(err)
	}
	if !strings.Contains(string(output), "Application ready #details") || gate.wakes.Load() != 1 || gate.polls.Load() != 2 {
		t.Fatalf("did not return from the loading page to the original URL: wakes=%d polls=%d body=%s", gate.wakes.Load(), gate.polls.Load(), output)
	}
}
