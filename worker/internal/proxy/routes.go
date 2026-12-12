package proxy

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strconv"
	"sync/atomic"
)

type manifest struct {
	Version int                      `json:"version"`
	Routes  map[string]manifestRoute `json:"routes"`
}

type manifestRoute struct {
	Generation string   `json:"generation"`
	Upstreams  []string `json:"upstreams"`
}

type route struct {
	ref       RouteRef
	upstreams []*url.URL
	next      atomic.Uint64
}

func (r *route) upstream() *url.URL {
	return r.upstreams[(r.next.Add(1)-1)%uint64(len(r.upstreams))]
}

type routingSnapshot struct {
	byID   map[string]*route
	digest string
}

// Routes loads a worker-provisioned manifest atomically. Invalid updates leave the
// last usable snapshot installed, and requests pin their selected route until completion.
type Routes struct {
	current atomic.Pointer[routingSnapshot]
}

func (r *Routes) Load(body []byte) error {
	if len(body) > 8*1024*1024 {
		return errors.New("routing manifest exceeds 8 MiB")
	}
	digestBytes := sha256.Sum256(body)
	digest := hex.EncodeToString(digestBytes[:])
	if digest == r.Digest() {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	var config manifest
	if err := decoder.Decode(&config); err != nil {
		return err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return errors.New("routing manifest must contain exactly one object")
	}
	if config.Version != 1 || config.Routes == nil {
		return errors.New("unsupported or incomplete routing manifest")
	}
	snapshot := &routingSnapshot{byID: make(map[string]*route, len(config.Routes)), digest: digest}
	for id, entry := range config.Routes {
		if !validIdentifier(id) || !validIdentifier(entry.Generation) || len(entry.Upstreams) == 0 {
			return fmt.Errorf("invalid routing manifest route %q", id)
		}
		route := &route{ref: RouteRef{Generation: entry.Generation, Route: id}}
		for _, address := range entry.Upstreams {
			upstream, err := url.Parse(address)
			if err != nil || !validUpstream(upstream) {
				return fmt.Errorf("route %q does not have a valid HTTP loopback upstream", id)
			}
			route.upstreams = append(route.upstreams, upstream)
		}
		snapshot.byID[id] = route
	}
	r.current.Store(snapshot)
	return nil
}

func (r *Routes) lookup(id string) (*route, bool) {
	if current := r.current.Load(); current != nil {
		route, exists := current.byID[id]
		return route, exists
	}
	return nil, false
}

func (r *Routes) Digest() string {
	if current := r.current.Load(); current != nil {
		return current.digest
	}
	return ""
}

func validIdentifier(value string) bool {
	if len(value) == 0 || len(value) > 128 {
		return false
	}
	for _, c := range value {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-' || c == ':' {
			continue
		}
		return false
	}
	return true
}

func validUpstream(target *url.URL) bool {
	if target.Scheme != "http" || target.User != nil || target.Path != "" || target.RawQuery != "" || target.ForceQuery || target.Fragment != "" {
		return false
	}
	ip, port, err := net.SplitHostPort(target.Host)
	if err != nil || !net.ParseIP(ip).IsLoopback() {
		return false
	}
	portNumber, err := strconv.ParseUint(port, 10, 16)
	return err == nil && portNumber != 0
}
