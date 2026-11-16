package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/aristath/Clara/packages/core"
	storage "github.com/aristath/go-storage"
)

func main() {
	if handled, err := core.ProcessUtility(); handled {
		if err != nil {
			var child *exec.ExitError
			if len(os.Args) > 1 && os.Args[1] == "--run" && errors.As(err, &child) && child.ExitCode() > 0 {
				log.Print(err)
				os.Exit(child.ExitCode())
			}
			log.Fatal(err)
		}
		return
	}
	config, err := core.LoadConfig(filepath.Join("data", "runtime.json"))
	if err != nil {
		log.Fatal(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	root := filepath.Join(home, ".clara")
	appRoot, err := filepath.Abs(".")
	if err != nil {
		log.Fatal(err)
	}
	credential := filepath.Join(root, "shared", "service-auth.json")
	// Reserve the public listener first; another Core must not disturb either
	// private owner endpoint before discovering the existing application.
	listener, err := net.Listen("tcp", config.Address)
	if err != nil {
		log.Fatal(err)
	}
	if err := storage.MkdirAll(root, 0700); err != nil {
		listener.Close()
		log.Fatal(err)
	}
	claim, err := storage.TryLockDirectory(root)
	if err != nil {
		listener.Close()
		log.Fatalf("Application storage is already owned or unavailable: %v", err)
	}
	defer claim.Close()
	private, err := core.ListenOwnerSocket(filepath.Join(root, core.OwnerSocketName))
	if err != nil {
		listener.Close()
		log.Fatal(err)
	}
	defer private.Close()
	execution := &url.URL{Scheme: "unix", Path: filepath.Join(root, core.ExecutionSocketName)}
	application := core.NewApplication(root, appRoot, config.DefaultUser, credential, execution)
	defer application.Close()
	server := core.NewServer(config.Address, application)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	results := make(chan error, 2)
	go func() { results <- server.Serve(private) }()
	go func() { results <- server.Serve(listener) }()
	application.StartMobileAccess(listener.Addr().(*net.TCPAddr).Port)
	application.StartBackgroundServices()
	log.Printf("Clara Go listening on http://%s", listener.Addr())
	var failed error
	select {
	case failed = <-results:
	case <-ctx.Done():
	}
	deadline, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	if err := application.DetachExecution(deadline); err != nil {
		log.Printf("Execution replacement retains accepted work with its original provider: %v", err)
	}
	if err := server.Shutdown(deadline); err != nil {
		log.Printf("Closing remaining front-door connections: %v", err)
		_ = server.Close()
	}
	if failed != nil && !errors.Is(failed, http.ErrServerClosed) {
		log.Printf("Core listener failed: %v", failed)
		os.Exit(1)
	}
}
