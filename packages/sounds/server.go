package sounds

import (
	"context"
	j "github.com/aristath/go-storage/jsonvalue"
	"sync"
)

// Server admits cancellation identities before dispatching work. A later cancel
// therefore cannot overtake registration of an earlier render on the same pipe.
type Server struct {
	ctx  context.Context
	mu   sync.Mutex
	jobs map[string]context.CancelFunc
}

func NewServer(ctx context.Context) *Server {
	return &Server{ctx: ctx, jobs: map[string]context.CancelFunc{}}
}
func (s *Server) Accept(data []byte) func() []byte {
	decoded, err := j.Decode(data)
	if err != nil {
		return func() []byte { return Handle(s.ctx, data) }
	}
	envelope := obj(decoded)
	q := obj(envelope.Get("request"))
	restored, err := j.DecodeSpecialNumbers(q, arr(q.Get("numbers")))
	if err != nil {
		return func() []byte { return Handle(s.ctx, data) }
	}
	q = obj(restored)
	id := str(q.Get("requestId"))
	ctx, cancel := context.WithCancel(s.ctx)
	s.mu.Lock()
	if q.Get("op") == "cancel" {
		if stop := s.jobs[id]; stop != nil {
			stop()
		}
		s.mu.Unlock()
		cancel()
		return func() []byte {
			return j.Encode(j.New("id", envelope.Get("id"), "reply", j.New("value", j.New("result", nil))))
		}
	}
	if id != "" {
		s.jobs[id] = cancel
	}
	s.mu.Unlock()
	return func() []byte {
		defer cancel()
		defer func() { s.mu.Lock(); delete(s.jobs, id); s.mu.Unlock() }()
		safe, numbers := j.EncodeSpecialNumbers(Run(ctx, q))
		obj(safe).Set("numbers", numbers)
		return j.Encode(j.New("id", envelope.Get("id"), "reply", j.New("value", safe)))
	}
}
