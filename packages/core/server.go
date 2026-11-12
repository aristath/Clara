package core

import (
	"context"
	"net/http"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

type Server struct {
	*http.Server
	handler           http.Handler
	mu                sync.Mutex
	closing           bool
	upgradesPaused    bool
	applicationPaused bool
	upgrades          map[*http.Request]context.CancelFunc
}

func NewServer(address string, handler http.Handler) *Server {
	s := &Server{handler: handler, upgrades: make(map[*http.Request]context.CancelFunc)}
	s.Server = &http.Server{Addr: address, Handler: http.HandlerFunc(s.serve), ReadHeaderTimeout: time.Minute, ConnContext: ownerConnection}
	return s
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/_clara/connections" {
		s.connectionControl(w, r)
		return
	}
	s.mu.Lock()
	if s.closing || s.applicationPaused && !IsOwnerRequest(r, "") {
		s.mu.Unlock()
		http.Error(w, "Clara is shutting down", http.StatusServiceUnavailable)
		return
	}
	if r.Header.Get("Upgrade") != "" {
		if s.upgradesPaused {
			s.mu.Unlock()
			rejectSocket(w, 503)
			return
		}
		key := r
		ctx, cancel := context.WithCancel(r.Context())
		s.upgrades[key] = cancel
		r = r.WithContext(ctx)
		defer func() {
			cancel()
			s.mu.Lock()
			delete(s.upgrades, key)
			s.mu.Unlock()
		}()
	}
	s.mu.Unlock()
	s.handler.ServeHTTP(w, r)
}

// Full releases pause new upgrades and observe the same live request registry
// used by shutdown. Existing sessions keep running until their users disconnect.
func (s *Server) connectionControl(w http.ResponseWriter, r *http.Request) {
	if !IsOwnerRequest(r, "") {
		authError(w, 403, "Private owner transport is required")
		return
	}
	if r.Method != "POST" {
		authError(w, 404, "Not found")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	q, ok := readAuthObject(w, r, false)
	if !ok {
		return
	}
	command := q.Get("command")
	if command != "pause" && command != "resume" && command != "state" {
		authError(w, 400, "Unknown connection command")
		return
	}
	s.mu.Lock()
	switch command {
	case "pause":
		s.upgradesPaused = true
		if q.Get("application") == true {
			s.applicationPaused = true
		}
	case "resume":
		if s.closing {
			s.mu.Unlock()
			authError(w, 503, "Clara is shutting down")
			return
		}
		s.upgradesPaused = false
		if q.Get("application") == true {
			s.applicationPaused = false
		}
	case "state":
	}
	terminal, desktop := 0, 0
	for request := range s.upgrades {
		switch request.URL.Path {
		case "/api/terminal/ws", "/_clara/terminal":
			terminal++
		case "/api/desktop/ws":
			desktop++
		}
	}
	state := j.New("paused", s.upgradesPaused, "applicationPaused", s.applicationPaused, "terminal", terminal, "desktop", desktop)
	s.mu.Unlock()
	authJSON(w, 200, j.New("value", state))
}

func (s *Server) stopUpgrades() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closing = true
	// ReverseProxy closes both upgraded sockets on request-context cancellation.
	for _, cancel := range s.upgrades {
		cancel()
	}
}

func (s *Server) Shutdown(ctx context.Context) error {
	s.stopUpgrades()
	return s.Server.Shutdown(ctx)
}

func (s *Server) Close() error {
	s.stopUpgrades()
	return s.Server.Close()
}
