package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"regexp"
	"syscall"
	"time"
)

var admissionIdentifier = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)

// maxAdmissionConnections bounds the goroutines serving the admission socket.
const maxAdmissionConnections = 4096

// AdmissionCoordinator owns the per-generation gate and admission counting.
// It returns a release function only after atomically granting a warm lease.
// The transport invokes release when the proxy cancels or finishes forwarding.
type AdmissionCoordinator func(context.Context, AdmissionRequest) (AdmissionResponse, func(), error)

// ServeAdmission exposes only the local proxy protocol on an already
// provisioned restricted Unix socket. Peer identity is checked independently
// of the socket permissions. Podman job authorization is a separate channel.
func ServeAdmission(ctx context.Context, listener *net.UnixListener, proxyUID uint32, coordinate AdmissionCoordinator) error {
	if coordinate == nil {
		return errors.New("local admission coordinator is required")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { _ = listener.Close() })
	defer stop()
	defer listener.Close()
	active := make(chan struct{}, maxAdmissionConnections)
	// Refusals were silent, so a proxy that saturated the socket looked like an
	// application that would not wake. Counted, and reported at most once a
	// minute so a flood cannot also flood the journal.
	refused, lastReport := 0, time.Time{}
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case active <- struct{}{}:
			go func() {
				defer func() { <-active }()
				serveAdmission(ctx, conn, proxyUID, coordinate)
			}()
		default:
			_ = conn.Close()
			refused++
			if now := time.Now(); now.Sub(lastReport) >= time.Minute {
				log.Printf("runtime admission: refused %d connection(s) at the limit of %d concurrent admissions",
					refused, maxAdmissionConnections)
				refused, lastReport = 0, now
			}
		}
	}
}

func serveAdmission(ctx context.Context, conn *net.UnixConn, proxyUID uint32, coordinate AdmissionCoordinator) {
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if !matchPeerUID(conn, proxyUID) {
		return
	}
	if err := conn.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
		return
	}
	reader := bufio.NewReaderSize(conn, 8192)
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return
	}
	var request AdmissionRequest
	decoder := json.NewDecoder(bytes.NewReader(line))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil || decoder.Decode(new(any)) != io.EOF || !validRequest(request) {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	response, release, err := coordinate(callCtx, request)
	cancel()
	if release != nil {
		defer release()
	}
	if err != nil || !validResponse(request, response, release != nil) {
		_ = json.NewEncoder(conn).Encode(AdmissionResponse{Phase: "unavailable", Error: "Admission unavailable"})
		return
	}
	if err := json.NewEncoder(conn).Encode(response); err != nil || release == nil {
		return
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return
	}
	// The protocol has no further commands on a lease connection. EOF or
	// extraneous data both end the lease.
	_, _ = reader.ReadByte()
}

func validRequest(request AdmissionRequest) bool {
	if !uuidPattern.MatchString(request.Session) || !uuidPattern.MatchString(request.Generation) ||
		!admissionIdentifier.MatchString(request.Route) {
		return false
	}
	switch request.Type {
	case "admit", "wake":
		return request.Handle == ""
	case "status":
		return admissionIdentifier.MatchString(request.Handle)
	default:
		return false
	}
}

func validResponse(request AdmissionRequest, response AdmissionResponse, leased bool) bool {
	if leased != (request.Type == "admit" && response.Phase == "warm") || response.Error != "" ||
		(response.Handle != "" && !admissionIdentifier.MatchString(response.Handle)) {
		return false
	}
	switch response.Phase {
	case "warm", "sleeping", "stopping", "starting", "unavailable":
		return true
	default:
		return false
	}
}

func matchPeerUID(conn *net.UnixConn, uid uint32) bool {
	raw, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	matched := false
	err = raw.Control(func(fd uintptr) {
		credentials, err := syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
		matched = err == nil && credentials.Uid == uid
	})
	return err == nil && matched
}
