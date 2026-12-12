package proxy

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type testGate struct {
	phase   Phase
	active  atomic.Int32
	wakes   atomic.Int32
	watched RouteRef
}

func (g *testGate) Admit(_ context.Context, ref RouteRef) (Status, func(), error) {
	if ref != g.watched {
		return Status{Phase: Unavailable}, nil, nil
	}
	if g.phase != Warm {
		return Status{Phase: g.phase}, nil, nil
	}
	g.active.Add(1)
	return Status{Phase: Warm}, func() { g.active.Add(-1) }, nil
}

func (g *testGate) Wake(_ context.Context, ref RouteRef) (Status, error) {
	if ref != g.watched {
		return Status{Phase: Unavailable}, nil
	}
	g.wakes.Add(1)
	return Status{Phase: Starting, Handle: "current-op"}, nil
}

func (g *testGate) Status(_ context.Context, ref RouteRef, handle string) (Status, error) {
	if ref != g.watched || handle != "current-op" {
		return Status{Phase: Unavailable}, nil
	}
	return Status{Phase: g.phase, Handle: handle}, nil
}

func fixture(t *testing.T, target string, gate *testGate) (*Routes, http.Handler) {
	t.Helper()
	routes := new(Routes)
	if err := routes.Load([]byte(fmt.Sprintf(`{"version":1,"routes":{"app-a":{"generation":"g1","upstreams":[%q]},"app-b":{"generation":"g1","upstreams":[%q]}}}`, target, target))); err != nil {
		t.Fatal(err)
	}
	gate.watched = RouteRef{Generation: "g1", Route: "app-a"}
	return routes, NewHandler(routes, gate)
}

func request(method, path, route string, body io.Reader) *http.Request {
	r := httptest.NewRequest(method, path, body)
	r.Header.Set(RouteHeader, route)
	return r
}

func TestSleepNavigationAndScopedStatus(t *testing.T) {
	gate := &testGate{phase: Sleeping}
	_, handler := fixture(t, "http://127.0.0.1:30001", gate)
	api := httptest.NewRecorder()
	handler.ServeHTTP(api, request(http.MethodPost, "/install?version=2", "app-a", strings.NewReader("payload")))
	if api.Code != http.StatusServiceUnavailable || api.Header().Get("Retry-After") == "" || strings.Contains(api.Body.String(), "<html") {
		t.Fatalf("unexpected cold API response: %d %s", api.Code, api.Body.String())
	}
	page := httptest.NewRecorder()
	r := request(http.MethodGet, "/install?version=2", "app-a", nil)
	r.Header.Set("Accept", "text/html,application/xhtml+xml")
	r.Header.Set("Sec-Fetch-Mode", "navigate")
	r.Header.Set("Sec-Fetch-Dest", "document")
	handler.ServeHTTP(page, r)
	for _, expected := range []string{"Starting application", `data-operation="current-op"`, "window.location.reload()"} {
		if !strings.Contains(page.Body.String(), expected) {
			t.Fatalf("cold page lacks %q", expected)
		}
	}
	if !strings.Contains(page.Header().Get("Content-Security-Policy"), "nonce-") || page.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing security headers on generated page")
	}
	manualStop := httptest.NewRecorder()
	handler.ServeHTTP(manualStop, request(http.MethodGet, "/", "app-b", nil))
	if gate.wakes.Load() != 2 {
		t.Fatal("a cold request to a manually stopped route requested a wake")
	}
	gate.phase = Starting
	status := httptest.NewRecorder()
	r = request(http.MethodGet, "/install?version=2", "app-a", nil)
	r.Header.Set(StatusHeader, "current-op")
	handler.ServeHTTP(status, r)
	if status.Code != http.StatusAccepted || status.Header().Get(resultHeader) != "current-op" {
		t.Fatalf("expected current operation to be starting, got %d", status.Code)
	}
	gate.phase = Warm
	ready := httptest.NewRecorder()
	handler.ServeHTTP(ready, r)
	if ready.Code != http.StatusNoContent || ready.Header().Get(resultHeader) != "current-op" || gate.wakes.Load() != 2 {
		t.Fatalf("status request did not observe readiness without waking: %d", ready.Code)
	}
	stale := httptest.NewRecorder()
	r.Header.Set(StatusHeader, "old-op")
	handler.ServeHTTP(stale, r)
	if stale.Code != http.StatusServiceUnavailable || stale.Header().Get(resultHeader) != "" {
		t.Fatalf("stale operation displayed as ready: %d", stale.Code)
	}
}

func TestWarmRequestPreservesRawURLAndAuthWithoutRetrying(t *testing.T) {
	gate := &testGate{phase: Warm}
	var attempts atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		if gate.active.Load() != 1 {
			t.Error("upstream handler admitted without an open lease")
		}
		if r.URL.Path == "/disconnect" {
			if _, err := io.Copy(io.Discard, r.Body); err != nil {
				t.Error(err)
			}
			connection, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = connection.Close()
			return
		}
		if r.RequestURI != "/a%2fb?filter=x;y&signature=%2f" || r.Host != "example.test" || r.Header.Get("X-Forwarded-Proto") != "https" || r.Header.Get("Authorization") != "Bearer app-token" || r.Header.Get("Range") != "bytes=2-" || r.Header.Get(RouteHeader) != "" {
			t.Errorf("modified upstream request: %s %s %v", r.Host, r.RequestURI, r.Header)
		}
		w.Header().Set("Location", "https://example.com/normal-redirect")
		w.WriteHeader(http.StatusFound)
	}))
	defer backend.Close()
	_, handler := fixture(t, backend.URL, gate)
	r := request(http.MethodGet, "/a%2fb?filter=x;y&signature=%2f", "app-a", nil)
	r.Host = "example.test"
	r.Header.Set("X-Forwarded-Proto", "https")
	r.Header.Set("Authorization", "Bearer app-token")
	r.Header.Set("Range", "bytes=2-")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, r)
	if response.Code != http.StatusFound || response.Header().Get("Location") != "https://example.com/normal-redirect" || gate.active.Load() != 0 {
		t.Fatalf("unexpected forwarded redirect: %d %v", response.Code, response.Header())
	}
	r = request(http.MethodPost, "/disconnect", "app-a", nil)
	r.Header.Set("Idempotency-Key", "single-attempt")
	failed := httptest.NewRecorder()
	handler.ServeHTTP(failed, r)
	if attempts.Load() != 2 || failed.Code != http.StatusBadGateway || gate.wakes.Load() != 0 || gate.active.Load() != 0 {
		t.Fatalf("disconnect retried or triggered a wake: attempts=%d code=%d", attempts.Load(), failed.Code)
	}
	requestBody := strings.NewReader(strings.Repeat("streamed upload\n", 10000))
	r = request(http.MethodPost, "/disconnect", "app-a", requestBody)
	failed = httptest.NewRecorder()
	handler.ServeHTTP(failed, r)
	if attempts.Load() != 3 || failed.Code != http.StatusBadGateway || gate.wakes.Load() != 0 || gate.active.Load() != 0 {
		t.Fatalf("disconnected upload retried or triggered a wake: attempts=%d code=%d", attempts.Load(), failed.Code)
	}
}

func TestUpgradeKeepsAdmissionUntilDisconnect(t *testing.T) {
	gate := &testGate{phase: Warm}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, stream, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer connection.Close()
		_, _ = stream.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		_ = stream.Flush()
		_, _ = io.Copy(io.Discard, stream)
	}))
	defer backend.Close()
	_, handler := fixture(t, backend.URL, gate)
	front := httptest.NewServer(handler)
	defer front.Close()
	connection, err := net.DialTimeout("tcp", front.Listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = io.WriteString(connection, "GET /socket HTTP/1.1\r\nHost: example.test\r\nX-Rudder-Route: app-a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	response, err := http.ReadResponse(bufio.NewReader(connection), &http.Request{Method: http.MethodGet})
	if err != nil || response.StatusCode != http.StatusSwitchingProtocols || gate.active.Load() != 1 {
		t.Fatalf("upgrade did not retain lease: %v %v active=%d", response, err, gate.active.Load())
	}
	_ = connection.Close()
	for deadline := time.Now().Add(time.Second); gate.active.Load() != 0; {
		if time.Now().After(deadline) {
			t.Fatal("upgrade lease was not released after disconnect")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestInvalidManifestRetainsPreviousDigest(t *testing.T) {
	routes, handler := fixture(t, "http://127.0.0.1:30001", &testGate{})
	previous := routes.Digest()
	if err := routes.Load([]byte(`{"version":1,"routes":{"app-a":{"generation":"g2","upstreams":["http://169.254.169.254:80"]}}}`)); err == nil {
		t.Fatal("accepted non-loopback upstream")
	}
	probe := httptest.NewRecorder()
	handler.ServeHTTP(probe, httptest.NewRequest(http.MethodGet, healthPath, nil))
	if probe.Code != http.StatusNoContent || probe.Header().Get("X-Rudder-Manifest-Sha256") != previous {
		t.Fatal("an invalid manifest replaced last-known-good routing")
	}
}
