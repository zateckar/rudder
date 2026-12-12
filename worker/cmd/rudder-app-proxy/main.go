package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"rudder.dev/worker/internal/proxy"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "protocol-version" {
		fmt.Println("1")
		return
	}
	addr := flag.String("listen", "127.0.0.1:8116", "loopback listen address")
	manifest := flag.String("manifest", "/var/lib/rudder/app-proxy/routes.json", "worker route manifest")
	socket := flag.String("runtime-socket", "/run/rudder/app-runtime.sock", "local runtime admission socket")
	certFile := flag.String("tls-cert", "/etc/rudder/app-proxy/tls.crt", "proxy TLS certificate")
	keyFile := flag.String("tls-key", "/etc/rudder/app-proxy/tls.key", "proxy TLS private key")
	caFile := flag.String("client-ca", "/etc/rudder/app-proxy/traefik-ca.crt", "CA dedicated to this worker's Traefik client")
	flag.Parse()
	host, _, err := net.SplitHostPort(*addr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		log.Fatal("the app proxy must listen on a loopback IP address")
	}
	gate, err := proxy.NewUnixGate(*socket)
	if err != nil {
		log.Fatal(err)
	}
	caPEM, err := os.ReadFile(*caFile)
	if err != nil {
		log.Fatal(err)
	}
	caPool := x509.NewCertPool()
	if !caPool.AppendCertsFromPEM(caPEM) {
		log.Fatal("invalid Traefik client CA certificate")
	}
	routes := new(proxy.Routes)
	if err := loadManifest(routes, *manifest); err != nil {
		log.Fatal(err)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go reloadManifest(ctx, routes, *manifest)
	server := &http.Server{
		Addr:              *addr,
		Handler:           proxy.NewHandler(routes, gate),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    64 * 1024,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			ClientAuth: tls.RequireAndVerifyClientCert,
			ClientCAs:  caPool,
		},
		// Traefik connects using HTTP/1.1 so application WebSocket upgrades remain
		// ordinary bidirectional tunnels on this transport.
		TLSNextProto: map[string]func(*http.Server, *tls.Conn, http.Handler){},
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-ctx.Done()
		deadline, stop := context.WithTimeout(context.Background(), 15*time.Second)
		defer stop()
		_ = server.Shutdown(deadline)
	}()
	if err := server.ListenAndServeTLS(*certFile, *keyFile); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-stopped
}

func loadManifest(routes *proxy.Routes, path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	body, err := io.ReadAll(io.LimitReader(file, 8*1024*1024+1))
	if err != nil {
		return err
	}
	if err := routes.Load(body); err != nil {
		return fmt.Errorf("load route manifest: %w", err)
	}
	return nil
}

func reloadManifest(ctx context.Context, routes *proxy.Routes, path string) {
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	var previousError string
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			err := loadManifest(routes, path)
			if err == nil {
				previousError = ""
			} else if err.Error() != previousError {
				log.Print(err)
				previousError = err.Error()
			}
		}
	}
}
