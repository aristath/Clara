package domains

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookStructuredToolsKeepPredecessorInvocationIDs(t *testing.T) {
	f := nativeScriptFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("identity check dispatched inference") })
	h := f.pump.x.handler
	nativePlaybookProcessTransport(t, h, nil)
	dir := stringValue(objectValue(f.request.Get("playbook")).Get("cwd"))
	path := filepath.Join(dir, "source.txt")
	if err := os.WriteFile(path, []byte("Native source"), 0600); err != nil {
		t.Fatal(err)
	}
	read := j.New("id", "read", "type", "tool", "config", j.New("tool", "read_file", "args", j.New("path", path)))
	steps := []any{read, j.New("id", "each", "type", "loop", "config", j.New("stepId", "items", "parseAs", "lines", "concurrency", 2), "body", []any{read})}
	target := j.New("id", "invocation-contract", "name", "Invocation contract", "cwd", dir, "steps", steps)
	a, err := f.pump.prepareActions(t.Context(), f.request, j.New("target", target, "scope", j.New("profile", "playbooks"), "ignoreAgentIdle", true))
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	observed := map[string]string{}
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		frame := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && frame.Get("stage") == "registered" && objectValue(frame.Get("toolInvocation")).Get("name") == "read_file" {
			mu.Lock()
			observed[stringValue(frame.Get("callId"))] = stringValue(objectValue(frame.Get("context")).Get("invocationId"))
			mu.Unlock()
		}
		return original(ctx, action, user, args)
	}
	completed := 0
	err = playbooks.RunExecution(t.Context(), t.Context(), j.New("steps", steps, "runId", "run", "cwd", dir, "outputs", j.New("items", "first\nsecond")), playbooks.ExecutionHost{
		Execute: a.execute, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge,
		Emit: func(event *j.Object) error {
			if event.Get("type") == "node:error" {
				t.Error("native tool failed", string(j.Encode(event)))
			}
			if event.Get("type") == "node:complete" && event.Get("id") == "read" {
				completed++
			}
			return nil
		},
	})
	// execution-actions.ts supplied `${runId}:${call.path}:${step.id}` separately
	// from the registry's `${runId}:${call.path}/${step.id}` call identity.
	expected := map[string]string{"run:/read": "run::read", "run:each[0]/read": "run:each[0]:read", "run:each[1]/read": "run:each[1]:read"}
	if err != nil || completed != 3 || !reflect.DeepEqual(observed, expected) || a.toolContext.Has("invocationId") {
		t.Fatal("structured tool identity changed or leaked across concurrent steps", err, completed, observed, expected)
	}
}
