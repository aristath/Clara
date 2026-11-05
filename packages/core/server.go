package core

import (
	"context"
	"net/http"
	"sync"
	"time"
)

type Server struct {
	*http.Server
	handler  http.Handler
	mu       sync.Mutex
	closing  bool
	upgrades map[*http.Request]context.CancelFunc
}

func NewServer(address string, handler http.Handler) *Server {
	s := &Server{handler: handler, upgrades: make(map[*http.Request]context.CancelFunc)}
	s.Server = &http.Server{Addr: address, Handler: http.HandlerFunc(s.serve), ReadHeaderTimeout: time.Minute, ConnContext: ownerConnection}
	return s
}

func (s *Server) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		http.Error(w, "Clara is shutting down", http.StatusServiceUnavailable)
		return
	}
	if r.Header.Get("Upgrade") != "" {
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
