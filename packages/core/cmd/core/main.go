package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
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
	credential := filepath.Join(home, ".clara", "shared", "service-auth.json")
	if core.ServiceAuthToken(credential) == "" {
		log.Print("Service credential unavailable; local assertions remain disabled until shared/service-auth.json is repaired")
	}
	server := core.NewServer(config.Address, core.NewLegacyHandler(config.Legacy, credential))
	listener, err := net.Listen("tcp", config.Address)
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	drained := make(chan struct{})
	go func() {
		<-ctx.Done()
		deadline, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if err := server.Shutdown(deadline); err != nil {
			log.Printf("Closing remaining front-door connections: %v", err)
			_ = server.Close()
		}
		close(drained)
	}()
	log.Printf("Clara Go listening on http://%s", listener.Addr())
	if err = server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
	<-drained
}
