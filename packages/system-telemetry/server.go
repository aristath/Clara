package telemetry

import (
	"context"
	"errors"
	"sync"
)

type Server struct {
	ctx    context.Context
	mu     sync.Mutex
	engine *Engine
}

func NewServer(ctx context.Context) *Server { return &Server{ctx: ctx} }

func (s *Server) Configured() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.engine != nil
}

// Call composes the same owner directly into the application.
func (s *Server) Call(op, action string, config Config) (any, error) {
	switch op {
	case "start", "metrics":
		s.mu.Lock()
		if s.engine == nil {
			s.engine = New(s.ctx, config)
		}
		engine := s.engine
		s.mu.Unlock()
		if op == "metrics" {
			return engine.Metrics(s.ctx)
		}
		return nil, nil
	case "power":
		return Power(s.ctx, powerSockets, action)
	default:
		return nil, errors.New("Unknown telemetry operation")
	}
}
