package runtime

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAdmissionLeaseReleasesOnDisconnect(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	addr := &net.UnixAddr{Name: filepath.Join(t.TempDir(), "gate.sock"), Net: "unix"}
	listener, err := net.ListenUnix("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	released := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- ServeAdmission(ctx, listener, uint32(os.Getuid()), func(_ context.Context, request AdmissionRequest) (AdmissionResponse, func(), error) {
			if request.Type != "admit" || request.Generation != generationID || request.Session != firstSession || request.Route != "primary" {
				t.Errorf("received wrong admission request: %+v", request)
			}
			return AdmissionResponse{Phase: "warm"}, func() { close(released) }, nil
		})
	}()
	conn, err := net.DialUnix("unix", nil, addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := json.NewEncoder(conn).Encode(AdmissionRequest{Type: "admit", Generation: generationID, Session: firstSession, Route: "primary"}); err != nil {
		t.Fatal(err)
	}
	var response AdmissionResponse
	if err := json.NewDecoder(bufio.NewReader(conn)).Decode(&response); err != nil || response.Phase != "warm" {
		t.Fatalf("got response %+v, %v", response, err)
	}
	select {
	case <-released:
		t.Fatal("lease released while transport was still open")
	default:
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-released:
	case <-time.After(time.Second):
		t.Fatal("lease did not release")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
