package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func resultHistoryFixture(t *testing.T, status string) (*Handler, *j.Object, string) {
	t.Helper()
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users", "user-1", "chats")
	fields := j.New("directory", directory, "userId", "user-1", "now", 1000)
	for _, id := range []string{"parent", "worker"} {
		if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create", "sessionId", id, "name", id))); err != nil {
			t.Fatal(err)
		}
	}
	value, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "sessionId", "parent", "role", "assistant", "content", "Accepted work", "requestId", "reply")))
	if err != nil {
		t.Fatal(err)
	}
	message := objectValue(objectValue(value).Get("value"))
	if !truthy(message.Get("id")) {
		t.Fatal("Fixture did not allocate an owned message")
	}
	value, err = h.jobCall("user-1", "create", j.New("name", "fixture", "callId", "accepted", "args", j.New(), "owner", j.New("userId", "user-1", "sessionId", "parent", "messageId", message.Get("id"), "runId", "origin", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	jobID := objectValue(value).Get("id")
	if _, err := h.jobCall("user-1", "finish", jobID, status, j.New("ok", status == "succeeded", "text", "Exact accepted output")); err != nil {
		t.Fatal(err)
	}
	value, err = h.jobCall("user-1", "getMetadata", jobID)
	if err != nil {
		t.Fatal(err)
	}
	row, err := conversations.Read(directory, "worker")
	if err != nil {
		t.Fatal(err)
	}
	chat := objectValue(row.Get("chat"))
	objectValue(chat.Get("metadata")).Set("archived_at", 1000)
	chat.Ensure("state").Set("runs", j.New("origin", j.New("id", "origin", "kind", "chat", "title", "Worker origin", "refId", "worker", "status", "cancelled", "summary", nil, "error", nil, "createdAt", 1000, "updatedAt", 2000, "sequenceId", 1000)))
	if _, err := conversations.Write(directory, chat, false, "", stringValue(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	path, err := conversations.Path(directory, "worker")
	if err != nil {
		t.Fatal(err)
	}
	return h, objectValue(value), path
}

func TestResultFailureCancellationUsesExactArchivedGlobalHistory(t *testing.T) {
	h, job, _ := resultHistoryFixture(t, "failed")
	reply := h.toolFailureRecovery(context.Background(), j.New("op", "events", "user", "user-1", "sessionId", "parent"))
	if reply.Get("error") != nil || len(values(reply.Get("result"))) != 0 {
		t.Fatalf("Cancelled global origin resumed: %s", j.Encode(reply))
	}
	result, err := h.jobCall("user-1", "getResult", job.Get("id"))
	if err != nil || objectValue(result).Get("text") != "Exact accepted output" {
		t.Fatal("Cancellation discarded accepted output", err)
	}
}

func TestResultFailureHistoryOutageIsNotAbsence(t *testing.T) {
	h, job, path := resultHistoryFixture(t, "failed")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("damaged origin record"), 0600); err != nil {
		t.Fatal(err)
	}
	reply := h.toolFailureRecovery(context.Background(), j.New("op", "events", "user", "user-1", "sessionId", "parent"))
	if reply.Get("error") == nil {
		t.Fatal("Unavailable origin history became empty recovery state")
	}
	if err := os.WriteFile(path, before, 0600); err != nil {
		t.Fatal(err)
	}
	reply = h.toolFailureRecovery(context.Background(), j.New("op", "events", "user", "user-1", "sessionId", "parent"))
	if reply.Get("error") != nil || len(values(reply.Get("result"))) != 0 {
		t.Fatal("Repaired history did not recover automatically", string(j.Encode(reply)))
	}
	result, err := h.jobCall("user-1", "getResult", job.Get("id"))
	if err != nil || objectValue(result).Get("text") != "Exact accepted output" {
		t.Fatal("History recovery lost accepted output", err)
	}
}

func TestResultFailureRetainsEphemeralCancellationAfterReplayExpiry(t *testing.T) {
	h, original, _ := resultHistoryFixture(t, "failed")
	ctx := context.Background()
	call := func(command string, fields ...any) *j.Object {
		t.Helper()
		reply := h.privateCall(j.New("domain", "live-runs", "user", "user-1", "request", j.New("command", command, "id", "ephemeral-origin").Merge(j.New(fields...))))
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
		return reply
	}
	call("create", "sessionId", "", "now", 1000)
	call("finish", "status", "cancelled", "now", 2000)
	call("cleanup", "now", 1000000)
	if snapshot, err := h.liveRuns.Snapshot("user-1", "ephemeral-origin"); err != nil || snapshot != nil {
		t.Fatal("Fixture did not expire the ephemeral replay", err)
	}
	origin, err := h.toolOriginRecord("user-1", "ephemeral-origin")
	if err != nil || origin.Get("status") != "cancelled" {
		t.Fatal("Replay expiry discarded exact cancellation history", err)
	}
	owner := objectValue(original.Get("owner")).Copy().Merge(j.New("runId", "ephemeral-origin"))
	value, err := h.jobCall("user-1", "create", j.New("name", "fixture", "callId", "ephemeral-failure", "args", j.New(), "owner", owner, "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	id := objectValue(value).Get("id")
	if _, err := h.jobCall("user-1", "finish", id, "failed", j.New("ok", false, "text", "Accepted ephemeral output")); err != nil {
		t.Fatal(err)
	}
	reply := h.toolFailureRecovery(ctx, j.New("op", "events", "user", "user-1", "sessionId", "parent"))
	if reply.Get("error") != nil || len(values(reply.Get("result"))) != 0 {
		t.Fatal("Expired cancelled ephemeral origin resumed", string(j.Encode(reply)))
	}
	result, err := h.jobCall("user-1", "getResult", id)
	if err != nil || objectValue(result).Get("text") != "Accepted ephemeral output" {
		t.Fatal("Ephemeral cancellation discarded accepted output", err)
	}
}
