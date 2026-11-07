package domains

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func externalRuntime(t *testing.T, answer func(string, string) (any, error)) (*executionRuntime, *j.Object) {
	t.Helper()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	retained := map[string]*j.Object{}
	h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			return j.New("active", []any{}), nil
		}
		if action != "jobProvider" || user != "user-1" {
			return nil, errors.New("unexpected external observer")
		}
		mu.Lock()
		defer mu.Unlock()
		q := objectValue(args)
		id := stringValue(q.Get("id"))
		switch q.Get("command") {
		case "list":
			calls := []any{}
			for id, reply := range retained {
				calls = append(calls, reply.Copy().Merge(j.New("id", id)))
			}
			return j.New("host", "external-test", "calls", calls), nil
		case "start":
			if retained[id] == nil {
				effect := objectValue(objectValue(q.Get("input")).Get("effect"))
				var result any
				var err error
				switch effect.Get("kind") {
				case "mcp-connect":
					schema := j.New("type", "object", "properties", j.New("run_id", j.New("type", "string")))
					result = j.New("handles", []any{j.New("name", "sentinel", "generation", "accepted-generation", "tools", []any{
						j.New("name", "task_run_get", "inputSchema", schema), j.New("name", "task_run_stop", "inputSchema", schema),
					})})
				case "mcp-call":
					selected := objectValue(effect.Get("selectedMcp"))
					if objectValue(selected.Get("handle")).Get("generation") != "accepted-generation" {
						t.Fatal("maintenance rebound its exact connection")
					}
					result, err = answer(stringValue(selected.Get("rawToolName")), stringValue(objectValue(effect.Get("args")).Get("run_id")))
				default:
					t.Fatal("maintenance used a second callback path", string(j.Encode(effect)))
				}
				retained[id] = j.New("host", "external-test", "status", "done", "receipt", id, "value", result, "input", q.Get("input"))
				if err != nil {
					retained[id].Set("failure", j.New("message", err.Error(), "storage", false))
				}
			}
		case "ack":
			if retained[id].Get("receipt") == q.Get("receipt") {
				delete(retained, id)
			}
		case "status":
		default:
			return nil, errors.New("unexpected maintenance operation")
		}
		if reply := retained[id]; reply != nil {
			return reply.Copy(), nil
		}
		return j.New("host", "external-test", "status", "missing"), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "external-test"))
	if err != nil {
		t.Fatal(err)
	}
	return x, j.New("id", "accepted", "name", "mcp__sentinel__task_runs_enqueue", "callId", "original-call",
		"owner", j.New("userId", "user-1", "runId", "original-run", "profile", "chat"), "result", j.New("ok", true, "text", "queued", "data", j.New("accepted", true)))
}

func TestExternalJobCancellationKeepsItsConfirmedStopUntilCompletion(t *testing.T) {
	stops := []string{}
	x, job := externalRuntime(t, func(name, id string) (any, error) {
		if name != "task_run_stop" {
			t.Fatal("cancellation invoked another tool", name)
		}
		stops = append(stops, id)
		return j.New("text", "Stopped original run", "isError", false, "images", []any{}), nil
	})
	job.Set("status", "pending")
	job.Set("external", []any{j.New("kind", "sentinel_run", "id", "original"), j.New("kind", "sentinel_research", "id", "research"), j.New("kind", "unavailable_provider", "id", "unrelated")})
	ctx := context.Background()
	for range 2 {
		if err := x.effects().Cancel(ctx, job); err != nil {
			t.Fatal(err)
		}
		if ready, err := x.acknowledgeTool(ctx, job); err != nil || !ready {
			t.Fatal(err)
		}
		if err := x.acknowledgeProviders(ctx, job, false); err != nil {
			t.Fatal(err)
		}
	}
	if len(stops) != 1 || stops[0] != "original" {
		t.Fatal("repeated a confirmed stop or targeted another provider", stops)
	}
	job.Set("status", "cancelled")
	if ready, err := x.acknowledgeTool(ctx, job); err != nil || !ready {
		t.Fatal(err)
	}
	if err := x.acknowledgeProviders(ctx, job, false); err != nil {
		t.Fatal(err)
	}
	retained, err := x.providerRequest(ctx, "user-1", j.New("command", "list"))
	if err != nil || len(values(retained.Get("calls"))) != 0 {
		t.Fatal("terminal cancellation retained its physical lease", retained, err)
	}
}

func TestExternalJobCancellationRetriesOnlyItsRejectedBatchItem(t *testing.T) {
	calls := map[string]int{}
	x, job := externalRuntime(t, func(name, id string) (any, error) {
		calls[id]++
		if id == "retry" && calls[id] == 1 {
			return nil, errors.New("Target temporarily busy")
		}
		return j.New("text", "Stopped original run", "isError", false, "images", []any{}), nil
	})
	job.Set("status", "pending")
	job.Set("external", []any{j.New("kind", "sentinel_run", "id", "accepted"), j.New("kind", "sentinel_run", "id", "retry")})
	ctx := context.Background()
	if err := x.effects().Cancel(ctx, job); err == nil || err.Error() != "Target temporarily busy" {
		t.Fatal("stop failure was hidden", err)
	}
	for range 2 {
		if err := x.effects().Cancel(ctx, job); err != nil {
			t.Fatal("rejected stop could not recover", err)
		}
	}
	if calls["accepted"] != 1 || calls["retry"] != 2 {
		t.Fatal("replayed a confirmed stop or froze a rejection", calls)
	}
}

func TestExternalJobObservationKeepsEveryAcceptedBatchItem(t *testing.T) {
	ready, calls := false, 0
	x, job := externalRuntime(t, func(name, id string) (any, error) {
		calls++
		if name != "task_run_get" {
			t.Fatal("observation invoked another tool", name)
		}
		status := "error"
		if id == "good" {
			status = "running"
			if ready {
				status = "done"
			}
		}
		return j.New("text", string(j.Encode(j.New("id", id, "status", status))), "isError", false, "images", []any{}), nil
	})
	job.Set("external", []any{j.New("kind", "sentinel_run", "id", "bad"), j.New("kind", "sentinel_research", "id", "good")})
	ctx := context.Background()
	result, err := x.pollExternal(ctx, job)
	if err != nil || result != nil || calls != 2 {
		t.Fatal("partial completion discarded pending work", string(j.Encode(result)), err, calls)
	}
	if ready, err := x.acknowledgeTool(ctx, job); err != nil || !ready {
		t.Fatal(err)
	}
	if err := x.acknowledgeProviders(ctx, job, false); err != nil {
		t.Fatal(err)
	}
	ready = true
	result, err = x.pollExternal(ctx, job)
	outcomes := []any{j.New("id", "bad", "status", "error"), j.New("id", "good", "status", "done")}
	expected := j.New("ok", false, "text", `External tool execution did not fully succeed: [{"id":"bad","status":"error"}]`, "data", j.New("accepted", true, "partialOutcome", true, "outcomes", outcomes, "external", job.Get("external")))
	if err != nil || calls != 4 || !j.DeepEqual(result, expected) {
		t.Fatal("batch outcome or receipt observation changed", string(j.Encode(result)), err, calls)
	}
}

func TestExternalJobObservationRecoversWithoutInventingCompletion(t *testing.T) {
	for _, fault := range []string{"busy", "not found", "unknown process", "does not exist", "null", "false", "malformed", "unavailable"} {
		t.Run(fault, func(t *testing.T) {
			calls := 0
			x, job := externalRuntime(t, func(name, id string) (any, error) {
				calls++
				if fault == "null" || fault == "false" || fault == "malformed" {
					text := fault
					if fault == "malformed" {
						text = "{interrupted"
					}
					return j.New("text", text, "isError", false, "images", []any{}), nil
				}
				return nil, errors.New("Run " + fault)
			})
			kind := "sentinel_run"
			if fault == "unavailable" {
				kind = "unavailable_provider"
			}
			job.Set("external", []any{j.New("kind", kind, "id", "command")})
			result, err := x.pollExternal(context.Background(), job)
			if err != nil {
				t.Fatal(err)
			}
			if fault == "busy" || fault == "malformed" {
				if result != nil {
					t.Fatal("transient observation invented a failed action", string(j.Encode(result)))
				}
			} else if result.Get("ok") != false || objectValue(result.Get("data")).Get("outcomeUnknown") != true {
				t.Fatal("missing target became known success", string(j.Encode(result)))
			}
			if fault == "unavailable" && calls != 0 || fault != "unavailable" && calls != 1 {
				t.Fatal("observation used another provider or repeated its call", calls)
			}
		})
	}
}
