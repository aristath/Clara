package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

type invocationKey struct{}

type Request struct {
	CallKey    string          `json:"callKey"`
	Op         string          `json:"op"`
	ID         string          `json:"id"`
	RequestID  string          `json:"requestId"`
	Configs    []Config        `json:"configs"`
	State      *State          `json:"state"`
	Name       string          `json:"name"`
	Generation string          `json:"generation"`
	Args       json.RawMessage `json:"args"`
	Wait       bool            `json:"wait"`
	TimeoutMs  *int64          `json:"timeoutMs"`
	BaseURL    string          `json:"baseURL"`
	Cause      string          `json:"cause"`
}
type Reply struct {
	Value          any    `json:"value"`
	Error          string `json:"error,omitempty"`
	State          State  `json:"state"`
	Reason         string `json:"reason,omitempty"`
	Timeout        bool   `json:"timeout,omitempty"`
	OutcomeUnknown bool   `json:"outcomeUnknown,omitempty"`
}
type Server struct {
	Pool     *Pool
	ctx      context.Context
	mu       sync.Mutex
	requests map[string]context.CancelFunc
}

func NewServer(ctx context.Context) *Server {
	return &Server{Pool: NewPool(ctx), ctx: ctx, requests: map[string]context.CancelFunc{}}
}
func (s *Server) Accept(data []byte) func() []byte {
	var envelope struct {
		ID      any     `json:"id"`
		Request Request `json:"request"`
	}
	err := json.Unmarshal(data, &envelope)
	q := envelope.Request
	if err == nil {
		s.Pool.Restore(q.State)
	}
	ctx, cancel := context.WithCancel(s.ctx)
	if q.TimeoutMs != nil {
		cancel()
		ctx, cancel = context.WithTimeout(s.ctx, time.Duration(*q.TimeoutMs)*time.Millisecond)
	}
	s.mu.Lock()
	if q.Op == "cancel" && q.RequestID != "" {
		if stop, admitted := s.requests[q.RequestID]; admitted {
			if stop != nil {
				stop()
			}
		} else {
			// The control channel can overtake admission on the async channel.
			// Retain this cancellation until its matching request arrives.
			s.requests[q.RequestID] = nil
		}
	} else if q.Op != "cancel" && q.RequestID != "" {
		if stop, cancelled := s.requests[q.RequestID]; cancelled && stop == nil {
			cancel()
		}
		s.requests[q.RequestID] = cancel
	}
	s.mu.Unlock()
	return func() []byte {
		defer cancel()
		if q.Op != "cancel" && q.RequestID != "" {
			defer func() { s.mu.Lock(); delete(s.requests, q.RequestID); s.mu.Unlock() }()
		}
		var value any
		if err == nil {
			switch q.Op {
			case "reconcile":
				s.Pool.Reconcile(q.Configs)
			case "acquire":
				s.Pool.Acquire(q.ID, q.Configs)
				value = s.Pool.Snapshot(q.ID)
			case "retain-generation":
				err = s.Pool.RetainGeneration(q.ID, q.Generation)
				if err == nil {
					value = s.Pool.Snapshot(q.ID)
				}
			case "snapshot":
				s.Pool.Supervise()
				value = s.Pool.Snapshot(q.ID)
			case "initial":
				s.Pool.Initial(ctx, q.ID)
				value = s.Pool.Snapshot(q.ID)
			case "ensure":
				value = s.Pool.Ensure(ctx, q.ID, q.Name, q.Wait)
			case "release":
				s.Pool.Release(q.ID)
			case "shutdown":
				s.Pool.Shutdown()
			case "call":
				callCtx, stop := context.WithTimeout(ctx, time.Minute)
				value, err = s.Pool.Call(context.WithValue(callCtx, invocationKey{}, q.CallKey), q.Generation, q.Name, q.Args)
				stop()
			case "search":
				value, err = Search(ctx, q.BaseURL, q.Cause, q.Args)
			case "cancel":
			default:
				err = fmt.Errorf("Unknown MCP operation %q", q.Op)
			}
		}
		reply := Reply{Value: value, State: s.Pool.State()}
		if err != nil {
			reply.Error = err.Error()
			reply.Reason = failureReason(err)
			reply.Timeout = errors.Is(err, context.DeadlineExceeded)
			var failure *callFailure
			if errors.As(err, &failure) {
				reply.OutcomeUnknown = failure.uncertain
			}
		}
		result, _ := json.Marshal(map[string]any{"id": envelope.ID, "reply": map[string]any{"value": reply}})
		return result
	}
}
