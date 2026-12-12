package proxy

import (
	"context"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"strconv"
	"strings"
	"time"
)

const (
	RouteHeader  = "X-Rudder-Route"
	StatusHeader = "X-Rudder-Wake-Status"
	resultHeader = "X-Rudder-Wake-Result"
	healthPath   = "/__rudder_proxy_health"
)

type Phase string

const (
	Warm        Phase = "warm"
	Sleeping    Phase = "sleeping"
	Stopping    Phase = "stopping"
	Starting    Phase = "starting"
	Unavailable Phase = "unavailable"
)

// RouteRef is installed by the worker, then identified by trusted Traefik mTLS traffic.
type RouteRef struct {
	Generation string
	Route      string
}

type Status struct {
	Phase     Phase
	Handle    string
	LeaseLost <-chan struct{}
}

// AdmissionGate keeps the warm lease alive until release, including for upgraded sockets.
// Unavailable is distinct from a deliberate sleep and does not authorize a wake.
type AdmissionGate interface {
	Admit(context.Context, RouteRef) (Status, func(), error)
	Wake(context.Context, RouteRef) (Status, error)
	Status(context.Context, RouteRef, string) (Status, error)
}

type handler struct {
	routes    *Routes
	gate      AdmissionGate
	transport *http.Transport
}

// NewHandler expects an mTLS-authenticated listener dedicated to Traefik.
// The handler never resolves an upstream from a public Host, path, or query.
func NewHandler(routes *Routes, gate AdmissionGate) http.Handler {
	return &handler{
		routes: routes,
		gate:   gate,
		transport: &http.Transport{
			DialContext:        (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			DisableKeepAlives:  true, // even idempotency-key requests must issue at most one upstream attempt
			DisableCompression: true,
		},
	}
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ids := r.Header.Values(RouteHeader)
	if len(ids) == 0 && r.Method == http.MethodGet && r.URL.EscapedPath() == healthPath && r.URL.RawQuery == "" {
		w.Header().Set("X-Rudder-Manifest-Sha256", h.routes.Digest())
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if len(ids) != 1 {
		http.NotFound(w, r)
		return
	}
	route, exists := h.routes.lookup(ids[0])
	if !exists {
		http.NotFound(w, r)
		return
	}
	if handles := r.Header.Values(StatusHeader); len(handles) != 0 {
		if len(handles) != 1 || !validIdentifier(handles[0]) || r.Method != http.MethodGet || isUpgrade(r) {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Invalid status request", http.StatusBadRequest)
			return
		}
		h.writeStatus(w, r, route.ref, handles[0])
		return
	}

	state, release, err := h.gate.Admit(r.Context(), route.ref)
	if release != nil {
		defer release()
	}
	if err != nil {
		writeWaiting(w, r, "")
		return
	}
	if state.Phase == Warm && release != nil {
		if state.LeaseLost == nil {
			h.forward(w, r, route)
			return
		}
		select {
		case <-state.LeaseLost:
			writeWaiting(w, r, "")
			return
		default:
		}
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		go func() {
			select {
			case <-state.LeaseLost:
				cancel()
			case <-ctx.Done():
			}
		}()
		h.forward(w, r.WithContext(ctx), route)
		return
	}
	if state.Phase != Sleeping && state.Phase != Stopping && state.Phase != Starting {
		writeWaiting(w, r, "")
		return
	}
	// The incoming request is never buffered or replayed. If the app is asleep,
	// the caller gets a loading page or a retryable response and submits a fresh request.
	state, err = h.gate.Wake(r.Context(), route.ref)
	if err != nil || !validIdentifier(state.Handle) || (state.Phase != Warm && state.Phase != Starting && state.Phase != Stopping) {
		writeWaiting(w, r, "")
		return
	}
	writeWaiting(w, r, state.Handle)
}

func (h *handler) writeStatus(w http.ResponseWriter, r *http.Request, ref RouteRef, handle string) {
	w.Header().Set("Cache-Control", "no-store")
	status, err := h.gate.Status(r.Context(), ref, handle)
	if err != nil || status.Handle != handle {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	switch status.Phase {
	case Warm:
		w.Header().Set(resultHeader, handle)
		w.WriteHeader(http.StatusNoContent)
	case Starting, Stopping:
		w.Header().Set(resultHeader, handle)
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusAccepted)
	default:
		w.WriteHeader(http.StatusServiceUnavailable)
	}
}

func (h *handler) forward(w http.ResponseWriter, r *http.Request, route *route) {
	upstream := route.upstream()
	proxy := httputil.ReverseProxy{
		Transport: h.transport,
		Rewrite: func(req *httputil.ProxyRequest) {
			req.Out.URL.Scheme = upstream.Scheme
			req.Out.URL.Host = upstream.Host
			req.Out.URL.Path = req.In.URL.Path
			req.Out.URL.RawPath = req.In.URL.RawPath
			req.Out.URL.RawQuery = req.In.URL.RawQuery
			req.Out.URL.ForceQuery = req.In.URL.ForceQuery
			req.Out.URL.Opaque = ""
			req.Out.Host = req.In.Host
			// ReverseProxy strips these before rewrite. This input arrived from Traefik's
			// verified client certificate, so retain only its existing forwarding chain.
			for _, name := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if values := req.In.Header.Values(name); len(values) > 0 {
					req.Out.Header[name] = append([]string(nil), values...)
				}
			}
			req.Out.Header.Del(RouteHeader)
			req.Out.Header.Del(StatusHeader)
			req.Out.Header.Del(resultHeader)
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Application upstream is unavailable", http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(w, r)
}

func isUpgrade(r *http.Request) bool {
	return r.Header.Get("Upgrade") != "" || r.Method == http.MethodConnect
}

func isNavigation(r *http.Request) bool {
	if r.Method != http.MethodGet || isUpgrade(r) || r.Header.Get("Sec-Fetch-Mode") != "navigate" || r.Header.Get("Sec-Fetch-Dest") != "document" {
		return false
	}
	for _, candidate := range strings.Split(r.Header.Get("Accept"), ",") {
		media, params, err := mime.ParseMediaType(candidate)
		if err != nil || media != "text/html" {
			continue
		}
		if quality, exists := params["q"]; exists {
			if weight, err := strconv.ParseFloat(quality, 64); err != nil || !(weight > 0 && weight <= 1) {
				continue
			}
		}
		return true
	}
	return false
}
