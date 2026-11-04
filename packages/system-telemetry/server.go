package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
)

type Server struct {
	ctx    context.Context
	once   sync.Once
	engine *Engine
}

func NewServer(ctx context.Context) *Server { return &Server{ctx: ctx} }
func (s *Server) Request(data []byte) []byte {
	var q struct {
		ID      any `json:"id"`
		Request struct {
			Op     string `json:"op"`
			Action string `json:"action"`
			Config Config `json:"config"`
		} `json:"request"`
	}
	err := json.Unmarshal(data, &q)
	var value any
	if err == nil {
		switch q.Request.Op {
		case "start", "metrics":
			s.once.Do(func() { s.engine = New(s.ctx, q.Request.Config) })
			if q.Request.Op == "metrics" {
				value, err = s.engine.Metrics(s.ctx)
			}
		case "power":
			value, err = Power(s.ctx, powerSockets, q.Request.Action)
		default:
			err = errors.New("Unknown telemetry operation")
		}
	}
	reply := map[string]any{"value": value}
	if err != nil {
		reply["error"] = err.Error()
	}
	encoded, _ := json.Marshal(map[string]any{"id": q.ID, "reply": reply})
	return encoded
}
