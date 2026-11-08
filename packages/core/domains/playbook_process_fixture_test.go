package domains

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Real disposable processes behind the existing physical receipt boundary.
// The fixture retains results until canonical acknowledgement, as Node does.
func nativePlaybookProcessTransport(t *testing.T, h *Handler, accepted func(*j.Object, *j.Object) error) {
	t.Helper()
	original := h.effect
	var mu sync.Mutex
	physical := map[string]*j.Object{}
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "jobProvider" && q.Get("command") == "list" {
			return j.New("host", "physical", "calls", []any{}), nil
		}
		id := stringValue(q.Get("id"))
		if action != "jobProvider" || !strings.Contains(id, ":action:") || !strings.HasSuffix(id, ":tool-effect") {
			return original(ctx, action, user, args)
		}
		mu.Lock()
		retained := physical[id]
		mu.Unlock()
		if q.Get("command") == "start" && retained == nil {
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			var request process.Request
			input := effect
			if effect.Get("kind") == "playbook-process" {
				input = objectValue(effect.Get("request"))
			}
			if err := decode(input, &request); err != nil {
				return nil, err
			}
			command := process.Command{File: request.File, Args: request.Args, Cwd: request.Cwd, Env: request.Env, ReplaceEnv: request.ReplaceEnv, OwnDescendantSessions: request.OwnDescendantSessions,
				Timeout: time.Duration(contextNumber(request.TimeoutMs) * float64(time.Millisecond))}
			if effect.Get("kind") == "shell" {
				command.File, command.Args = "/bin/sh", []string{"-c", request.Command}
			}
			controls := make(chan process.Control, 1)
			output, err := process.Run(ctx, command, controls, func(event process.Event) bool {
				if event.Type == "started" {
					controls <- process.Control{Type: "admit"}
				}
				return true
			})
			if err != nil {
				return nil, err
			}
			result := wireObject(process.Result{Stdout: string(output.Stdout), Stderr: string(output.Stderr), StdoutBytes: output.Stdout,
				StderrBytes: output.Stderr, ExitCode: output.ExitCode, Signal: output.Signal, TimedOut: output.TimedOut, Cancelled: output.Cancelled, BufferExceeded: output.BufferExceeded})
			if accepted != nil {
				if err := accepted(effect, result); err != nil {
					return nil, err
				}
			}
			retained = j.New("host", q.Get("host"), "status", "done", "receipt", id, "value", result)
			mu.Lock()
			physical[id] = retained
			mu.Unlock()
		}
		if q.Get("command") == "ack" {
			mu.Lock()
			delete(physical, id)
			mu.Unlock()
			retained = nil
		}
		if retained == nil {
			return j.New("host", q.Get("host"), "status", "missing"), nil
		}
		return retained.Copy(), nil
	}
}
