package domains

import (
	"context"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeRunViewsPreserveMixedHistoryDetailsAndPrivateProviderGuards(t *testing.T) {
	root := t.TempDir()
	reads, detailReads := 0, 0
	shared := j.New("id", "task-run", "playbookId", "daily-research", "runAsUserId", "clara", "title", "Daily research", "status", "succeeded", "currentStepId", "fetch", "inputs", j.New("symbol", "EXAMPLE.US"), "playbookHash", "sha256:abc", "error", nil, "createdAt", 1000, "updatedAt", 3000)
	private := shared.Copy().Merge(j.New("id", "private", "runAsUserId", "other", "triggeringUserId", "other", "inputs", j.New("secret", "private")))
	initiated := shared.Copy().Merge(j.New("id", "initiated", "runAsUserId", "other", "triggeringUserId", "user-1", "updatedAt", 1500))
	h := New(root, root, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "liveFacts" {
			return j.New(), nil
		}
		if user != "user-1" {
			t.Fatal("facts escaped their authenticated profile", user)
		}
		reads++
		q := objectValue(args)
		switch q.Get("command") {
		case "playbook-runs":
			return []any{private, shared, initiated}, nil
		case "playbook-run":
			switch q.Get("id") {
			case "task-run":
				return shared, nil
			case "private":
				return private, nil
			}
		case "playbook-detail":
			detailReads++
			return j.New("steps", []any{j.New("stepId", "fetch", "status", "running")}, "events", []any{j.New("id", 1, "runId", "task-run", "stepId", "fetch", "eventType", "node:start", "payload", j.New("id", "fetch"), "createdAt", 1500)}), nil
		}
		return nil, nil
	})
	defer h.Close()
	directory := filepath.Join(root, "users", "user-1", "chats")
	if _, err := h.conversationState("mutation", j.New("command", "create", "directory", directory, "sessionId", "chat", "userId", "user-1", "name", "Chat", "now", 1000)); err != nil {
		t.Fatal(err)
	}
	call := func(command string, fields ...any) {
		t.Helper()
		reply := h.liveRuns.Call(context.Background(), j.New("command", command, "id", "chat-run", "userId", "user-1", "directory", directory, "sessionId", "chat").Merge(j.New(fields...)))
		if reply.Has("error") {
			t.Fatal(reply)
		}
	}
	call("create", "now", 1000)
	call("text", "text", "hello")
	call("finish", "status", "done", "now", 2000)
	h.activity.emit(j.New("type", "chunk", "userId", "user-1", "runId", "chat-run", "text", "hello"), true)
	h.activity.emit(j.New("type", "llm.token", "userId", "user-1", "runId", "chat-run", "text", "not history"), true)
	get := func(path string) (int, any) {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest("GET", path, nil), "user-1", false) {
			t.Fatal("native route was not served")
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err, w.Body.String())
		}
		return w.Code, value
	}
	status, result := get("/api/runs?limit=50")
	runs := values(result)
	if status != 200 || len(runs) != 3 || objectValue(runs[0]).Get("id") != "task-run" || objectValue(runs[1]).Get("id") != "chat-run" || objectValue(runs[2]).Get("id") != "initiated" {
		t.Fatal("mixed run order or private visibility changed", status, string(j.Encode(result)))
	}
	status, result = get("/api/runs/task-run?limit=200")
	detail := objectValue(result)
	if status != 200 || objectValue(detail.Get("run")).Get("summary") != "Current step: fetch" || objectValue(detail.Get("run")).Get("status") != "done" || objectValue(detail.Get("inputs")).Get("symbol") != "EXAMPLE.US" || detail.Get("playbookHash") != "sha256:abc" || len(values(detail.Get("steps"))) != 1 || objectValue(values(detail.Get("events"))[0]).Has("stepId") {
		t.Fatal("playbook detail interface changed", status, string(j.Encode(result)))
	}
	status, result = get("/api/runs/chat-run?limit=200")
	detail = objectValue(result)
	if status != 200 || objectValue(detail.Get("run")).Get("kind") != "chat" || len(values(detail.Get("events"))) != 1 || objectValue(values(detail.Get("events"))[0]).Get("eventType") != "chunk" {
		t.Fatal("chat history fallback changed", status, string(j.Encode(result)))
	}
	before := detailReads
	status, result = get("/api/runs/private")
	if status != 404 || detailReads != before || strings.Contains(string(j.Encode(result)), "secret") {
		t.Fatal("guessed ID read or exposed private playbook details", status, string(j.Encode(result)))
	}
	before = reads
	for _, path := range []string{"/api/runs?limit=nope", "/api/runs/task-run?limit=nope"} {
		status, _ := get(path)
		if status != 400 || reads != before {
			t.Fatal("invalid limit loaded run data", path, status)
		}
	}
}

func TestNativeInspectorUsesActualRunAndActivityEvidenceForEveryPhase(t *testing.T) {
	h := New(t.TempDir(), "", "user-1", nil)
	defer h.Close()
	h.liveRuns.Restore(j.New("id", "live", "userId", "clara", "sessionId", "thought", "status", "running", "phase", "preparing", "version", 1, "registration", 1, "updatedAt", 1000,
		"streamEvents", []any{j.New("type", "context", "usage", j.New("model", "test", "requestIndex", 3, "inputTokens", 123, "contextWindow", 4096))}))
	record := j.New("id", "live", "status", "running", "createdAt", 1000, "updatedAt", 1000, "error", nil)
	phase := func(expected string, captured *j.Object, pending ...any) {
		t.Helper()
		run, err := h.inspectedRun(record, "thought", pending, captured)
		if err != nil || run.Get("phase") != expected {
			t.Fatal("incorrect live phase", expected, run, err)
		}
		for _, value := range values(run.Get("events")) {
			if objectValue(value).Get("eventType") == "llm.token" {
				t.Fatal("raw tokens leaked into inspector history")
			}
		}
		if events := values(run.Get("events")); len(events) == 0 || objectValue(events[len(events)-1]).Get("eventType") != "context usage" {
			t.Fatal("context usage was omitted")
		}
	}
	phase("Preparing context", nil)
	h.liveRuns.Call(context.Background(), j.New("command", "phase", "userId", "clara", "id", "live", "phase", "responding"))
	emit := func(kind string) *j.Object {
		return h.activity.emit(j.New("type", kind, "userId", "clara", "sessionId", "thought", "runId", "live", "requestIndex", 3), true)
	}
	request := emit("llm.request.started")
	phase("Waiting for inference (admission or first token)", nil)
	captured := j.New("runId", "live", "requestIndex", 3, "capturedAt", liveEventTime(request)+1)
	phase("Waiting for first token (inference queue or prefill)", captured)
	emit("llm.first_token")
	phase("Generating", captured.Copy().Merge(j.New("capturedAt", liveEventTime(request))))
	emit("llm.token")
	phase("Generating", nil)
	emit("llm.request.finished")
	phase("Waiting for tools or background work", nil, "live")
	phase("Between model requests", nil)
	if denied := h.liveInspection("other", j.New()); contextNumber(objectValue(denied.Get("result")).Get("status")) != 403 {
		t.Fatal("non-primary inspector was admitted")
	}
}
