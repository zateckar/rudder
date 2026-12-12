package proxy

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"time"
)

type UnixGate struct {
	socket  string
	session string
}

// Session identifies this proxy process to the trusted worker registration step.
func (g *UnixGate) Session() string { return g.session }

func NewUnixGate(socket string) (*UnixGate, error) {
	if socket == "" {
		return nil, errors.New("runtime socket is required")
	}
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return nil, err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	session := fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
	return &UnixGate{socket: socket, session: session}, nil
}

type gateRequest struct {
	Type       string `json:"type"`
	Session    string `json:"session"`
	Generation string `json:"generation"`
	Route      string `json:"route"`
	Handle     string `json:"handle,omitempty"`
}

type gateResponse struct {
	Phase  Phase  `json:"phase"`
	Handle string `json:"handle"`
	Error  string `json:"error"`
}

func (g *UnixGate) Admit(ctx context.Context, ref RouteRef) (Status, func(), error) {
	return g.call(ctx, "admit", ref, "", true)
}

func (g *UnixGate) Wake(ctx context.Context, ref RouteRef) (Status, error) {
	status, _, err := g.call(ctx, "wake", ref, "", false)
	return status, err
}

func (g *UnixGate) Status(ctx context.Context, ref RouteRef, handle string) (Status, error) {
	status, _, err := g.call(ctx, "status", ref, handle, false)
	return status, err
}

func (g *UnixGate) call(ctx context.Context, action string, ref RouteRef, handle string, lease bool) (Status, func(), error) {
	deadline := time.Now().Add(4 * time.Second)
	if earlier, ok := ctx.Deadline(); ok && earlier.Before(deadline) {
		deadline = earlier
	}
	conn, err := (&net.Dialer{Deadline: deadline}).DialContext(ctx, "unix", g.socket)
	if err != nil {
		return Status{}, nil, err
	}
	leased := false
	defer func() {
		if !leased {
			_ = conn.Close()
		}
	}()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if err := conn.SetDeadline(deadline); err != nil {
		return Status{}, nil, err
	}
	message := gateRequest{Type: action, Session: g.session, Generation: ref.Generation, Route: ref.Route, Handle: handle}
	if err := json.NewEncoder(conn).Encode(message); err != nil {
		return Status{}, nil, err
	}
	reader := bufio.NewReaderSize(conn, 8192)
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return Status{}, nil, err
	}
	var reply gateResponse
	if err := json.Unmarshal(line, &reply); err != nil {
		return Status{}, nil, err
	}
	if reply.Error != "" {
		return Status{}, nil, errors.New("worker runtime rejected the request")
	}
	status := Status{Phase: reply.Phase, Handle: reply.Handle}
	if !lease || reply.Phase != Warm {
		return status, nil, nil
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return Status{}, nil, err
	}
	leasingEnded := make(chan struct{})
	status.LeaseLost = leasingEnded
	leased = true
	go func() {
		_, _ = io.Copy(io.Discard, reader)
		close(leasingEnded)
	}()
	return status, func() { _ = conn.Close() }, nil
}
