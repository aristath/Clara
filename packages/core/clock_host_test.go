package core

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
)

// A test binary hosts the actual application with a shared controllable clock.
// No clock flag, endpoint or configuration is compiled into the production entry.
func TestCoreClockHost(t *testing.T) {
	if os.Args[len(os.Args)-1] != "--clock-host" {
		t.Skip("controlled HTTP fixture entry")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	root, err := storage.CanonicalWritePath(filepath.Join(home, ".clara"))
	if err != nil {
		t.Fatal(err)
	}
	base, err := storage.CanonicalWritePath(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	relative, err := filepath.Rel(base, root)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		t.Fatal("controlled host requires a disposable home")
	}
	config, err := LoadConfig("data/runtime.json")
	if err != nil {
		t.Fatal(err)
	}
	public, err := net.Listen("tcp", config.Address)
	if err != nil {
		t.Fatal(err)
	}
	defer public.Close()
	private, err := ListenOwnerSocket(filepath.Join(root, OwnerSocketName))
	if err != nil {
		t.Fatal(err)
	}
	defer private.Close()
	appRoot, err := filepath.Abs(".")
	if err != nil {
		t.Fatal(err)
	}
	execution := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	application := NewApplication(root, appRoot, config.DefaultUser, filepath.Join(root, "shared/service-auth.json"), execution)
	defer application.Close()
	app := application.authentication
	var offset atomic.Int64
	app.clock = func() time.Time { return time.Now().Add(time.Duration(offset.Load()) * time.Millisecond) }
	var server *Server
	server = NewServer(config.Address, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/wrapper-file-test" || r.URL.Path == "/wrapper-file-test/download" {
			app.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/wrapper-file-test/download" {
					w.Header().Set("Content-Type", "text/plain")
					w.Header().Set("Content-Disposition", `attachment; filename="wrapper-http.txt"`)
					_, _ = w.Write([]byte("Exact fixture download\n"))
					return
				}
				body, err := storage.ReadFile(filepath.Join(appRoot, "wrapper-file-fixture.html"))
				if err != nil {
					http.NotFound(w, r)
					return
				}
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = w.Write(body)
			})).ServeHTTP(w, r)
			return
		}
		if r.Method == "POST" && r.URL.Path == "/_test/sockets" {
			var input struct {
				Open bool `json:"open"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil {
				http.Error(w, "invalid socket control", 400)
				return
			}
			server.mu.Lock()
			server.upgradesPaused = !input.Open
			if !input.Open {
				for _, cancel := range server.upgrades {
					cancel()
				}
			}
			server.mu.Unlock()
			json.NewEncoder(w).Encode(map[string]bool{"open": input.Open})
			return
		}
		if r.Method == "POST" && r.URL.Path == "/_test/clock/advance" {
			var input struct {
				Milliseconds int64 `json:"milliseconds"`
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil {
				http.Error(w, "invalid fixture clock", 400)
				return
			}
			offset.Add(input.Milliseconds)
			json.NewEncoder(w).Encode(map[string]int64{"now": app.clock().UnixMilli()})
			return
		}
		application.ServeHTTP(w, r)
	}))
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	go server.Serve(private)
	go server.Serve(public)
	application.StartMobileAccess(public.Addr().(*net.TCPAddr).Port)
	application.StartBackgroundServices()
	fmt.Fprintf(os.Stderr, "Clara Go listening on http://%s\n", public.Addr())
	<-ctx.Done()
	deadline, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	if err := server.Shutdown(deadline); err != nil {
		server.Close()
	}
}
