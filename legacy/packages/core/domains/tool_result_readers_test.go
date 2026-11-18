package domains

import (
	"context"

	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func resultReaderFixture(t *testing.T) (*Handler, *j.Object) {
	t.Helper()
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "jobProvider" {
			return j.New("host", "reader-test", "calls", []any{}, "status", "done", "receipt", "reader-delivery", "value", false), nil
		}
		return j.New("active", []any{}), nil
	})
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users", "user-1", "chats")
	chat := j.New("metadata", j.New("format", 2, "id", "chat", "name", "Original", "name_source", "manual", "created_at", 1, "updated_at", 1, "archived_at", nil, "agent_id", nil, "meta", j.New()), "messages", []any{}, "actions", j.New(), "state", j.New())
	if reply := h.conversations.Call(j.New("op", "write", "directory", directory, "chat", chat, "create", true), nil); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	value, err := h.jobCall("user-1", "create", j.New("name", "foreach", "callId", "original", "args", j.New(), "owner", j.New("userId", "user-1", "sessionId", "chat", "runId", "original", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	job := objectValue(value)
	for index := range 3 {
		meta := j.New("index", index, "status", "succeeded", "childId", nil, "sessionId", nil, "queueId", nil, "hasResult", true, "updatedAt", 1700000000000, "resultPreview", j.New("ok", true, "text", "Preview"))
		result := j.New("ok", true, "text", "Original α🐾", "data", j.New("index", index))
		if _, err := h.jobCall("user-1", "saveCheckpoint", job.Get("id"), j.New("iterations/"+j.String(float64(index))+"/meta.json", meta, "iterations/"+j.String(float64(index))+"/result.json", result)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.jobCall("user-1", "finish", job.Get("id"), "succeeded", j.New("ok", true, "text", "Original loop result")); err != nil {
		t.Fatal(err)
	}
	return h, job
}

func TestResultReadersUseTheCanonicalOwnerAndKeepSessionIsolation(t *testing.T) {
	h, job := resultReaderFixture(t)
	ctx := j.New("sessionId", "chat")
	page := invokeUntilCompleted(t, h, context.Background(), "user-1", "loop_results", j.New("job_id", job.Get("id"), "offset", "1", "limit", "1"), ctx.Copy().Merge(j.New("callId", "loop-page")))
	if page.Get("error") != nil {
		t.Fatal(string(j.Encode(page)))
	}
	data := objectValue(objectValue(page.Get("result")).Get("data"))
	if data.Get("total") != float64(3) || data.Get("next_offset") != float64(2) || len(values(data.Get("iterations"))) != 1 {
		t.Fatal(string(j.Encode(page)))
	}
	id := stringValue(objectValue(values(data.Get("iterations"))[0]).Get("result_id"))
	for _, session := range []string{"chat", "another-chat"} {
		read := invokeUntilCompleted(t, h, context.Background(), "user-1", "read_tool_result", j.New("result_id", id, "offset", "0", "max_chars", "16000"), ctx.Copy().Merge(j.New("callId", "read-"+session, "sessionId", session)))
		if session == "chat" {
			exact, err := j.Decode([]byte(stringValue(objectValue(read.Get("result")).Get("text"))))
			if err != nil || objectValue(exact).Get("text") != "Original α🐾" || objectValue(objectValue(exact).Get("data")).Get("index") != float64(1) {
				t.Fatal("Canonical result changed", string(j.Encode(read)), err)
			}
		} else if read.Get("error") == nil || read.Get("result") != nil {
			t.Fatal("Cross-session output exposed", string(j.Encode(read)))
		}
	}
	foreign := invokeUntilCompleted(t, h, context.Background(), "user-2", "loop_results", j.New("job_id", job.Get("id")), ctx.Copy().Merge(j.New("callId", "foreign")))
	if foreign.Get("error") != "Tool job not found" {
		t.Fatal("Foreign loop exposed", string(j.Encode(foreign)))
	}
	if h.execution != nil {
		t.Fatal("Saved result reads initialized physical execution")
	}
}

func TestResultReadersKeepTheOriginalIntentThroughSourceRepair(t *testing.T) {
	for _, name := range []string{"read_tool_result", "loop_results"} {
		t.Run(name, func(t *testing.T) {
			h, job := resultReaderFixture(t)
			args := j.New("job_id", job.Get("id"), "result_id", "loop:"+stringValue(job.Get("id"))+":1:result", "offset", 0, "limit", 1)
			path := filepath.Join(h.root, "users", "user-1", "chats", "chat.md")
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("Interrupted partial write"), 0600); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.WriteFile(path, original, 0600) }()
			first := h.InvokeTool(context.Background(), "user-1", name, args, j.New("callId", "repair", "executionHost", "reader-test", "sessionId", "chat"))
			if first.Get("retryable") != true || first.Get("next") == nil || first.Get("result") != nil {
				t.Fatal("Unavailable result became empty or completed", string(j.Encode(first)))
			}
			if err := os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			args.Set("job_id", "unrelated")
			args.Set("result_id", "unrelated")
			repaired := invokeUntilCompleted(t, h, context.Background(), "user-1", name, nil, j.New("next", first.Get("next")))
			if repaired.Get("error") != nil || objectValue(repaired.Get("result")).Get("ok") != true {
				t.Fatal("Repair lost original result intent", string(j.Encode(repaired)))
			}
			data := objectValue(objectValue(repaired.Get("result")).Get("data"))
			if name == "loop_results" && data.Get("job_id") != job.Get("id") || name == "read_tool_result" && data.Get("resultId") != "loop:"+stringValue(job.Get("id"))+":1:result" {
				t.Fatal("Repair used changed caller arguments", string(j.Encode(repaired)))
			}
		})
	}
}

func TestSavedConversationResultDoesNotDependOnTheActionStore(t *testing.T) {
	h, _ := resultReaderFixture(t)
	directory := filepath.Join(h.root, "users", "user-1", "chats")
	fields := j.New("action", "toolResults", "command", "materialize", "directory", directory, "userId", "user-1", "now", 1700000000000,
		"id", "saved-exact", "maxInlineTokens", 0, "input", j.New("sessionId", "chat", "toolCallId", "original-call", "result", "Original saved α🐾"))
	if saved := h.conversationToolCall(fields); saved.Get("error") != nil {
		t.Fatal(string(j.Encode(saved)))
	}
	// Ordinary saved conversation results do not read or initialize action
	// storage. Its independent outage must not prevent these useful reads.
	actions := filepath.Join(h.root, "users", "user-1", "actions")
	if err := os.MkdirAll(actions, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(actions, 0); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chmod(actions, 0700) }()
	read := invokeUntilCompleted(t, h, context.Background(), "user-1", "read_tool_result", j.New("result_id", "saved-exact", "offset", "9", "max_chars", "6"), j.New("callId", "independent", "sessionId", " chat ", "maxResultBytes", 1028))
	result := objectValue(read.Get("result"))
	if read.Get("error") != nil || result.Get("text") != "save" || objectValue(result.Get("data")).Get("nextOffset") != float64(13) {
		t.Fatal("Independent stored result/paging failed", string(j.Encode(read)))
	}
}
