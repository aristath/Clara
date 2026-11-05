package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/aristath/Clara/packages/core"
)

func main() {
	config, err := core.LoadConfig(filepath.Join("data", "runtime.json"))
	if err != nil {
		log.Fatal(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	root := filepath.Join(home, ".clara")
	credential := filepath.Join(root, "shared", "service-auth.json")
	// Reserve the public listener first; another Core must not disturb either
	// private owner endpoint before discovering the existing application.
	listener, err := net.Listen("tcp", config.Address)
	if err != nil {
		log.Fatal(err)
	}
	private, err := core.ListenOwnerSocket(filepath.Join(root, core.OwnerSocketName))
	if err != nil {
		listener.Close()
		log.Fatal(err)
	}
	defer private.Close()
	legacy := &url.URL{Scheme: "unix", Path: filepath.Join(root, core.LegacySocketName)}
	authentication := core.NewAuthApplication(root, config.DefaultUser, credential, legacy)
	defer authentication.Close()
	server := core.NewServer(config.Address, authentication.Handler(core.NewLegacyHandler(legacy, credential)))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	results := make(chan error, 2)
	go func() { results <- server.Serve(private) }()
	go func() { results <- server.Serve(listener) }()
	log.Printf("Clara Go listening on http://%s", listener.Addr())
	var failed error
	select {
	case failed = <-results:
	case <-ctx.Done():
	}
	deadline, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	if err := server.Shutdown(deadline); err != nil {
		log.Printf("Closing remaining front-door connections: %v", err)
		_ = server.Close()
	}
	if failed != nil && !errors.Is(failed, http.ErrServerClosed) {
		log.Printf("Core listener failed: %v", failed)
		os.Exit(1)
	}
}
