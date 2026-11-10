package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func thoughtChat(id string, meta *j.Object, messages []any) *j.Object {
	return j.New("metadata", j.New("format", float64(2), "id", id, "name", id, "name_source", "manual", "created_at", float64(1700000000000), "updated_at", float64(1700000000000), "agent_id", nil, "archived_at", nil, "meta", meta), "messages", messages)
}

// Compare the callback preparation with the actual predecessor's store calls.
// Canonical mutations/results are exercised separately, without a mock owner.
func TestThoughtToolPreparationMatchesActualPredecessor(t *testing.T) {
	bytes, err := os.ReadFile("testdata/thought-tool-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			directory := filepath.Join(root, "users", "clara", "chats")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if row.Get("state") != nil {
				meta := j.New("system", j.New("kind", "inner_thought", "ownerUserId", "clara"), "innerThought", row.Get("state"))
				if _, err := conversations.Write(directory, thoughtChat("inner_fixture", meta, []any{}), true, "", ""); err != nil {
					t.Fatal(err)
				}
			}
			h := New(root, app, "user-1", nil)
			defer h.Close()
			name := stringValue(row.Get("name"))
			args := objectValue(row.Get("args"))
			if row.Get("mode") == "registry" {
				prepared := h.toolRegistry(j.New("op", "prepare", "name", name, "args", args, "user", row.Get("user"), "context", row.Get("context")))
				if prepared.Get("error") != nil {
					t.Fatal(string(j.Encode(prepared)))
				}
				args = objectValue(prepared.Get("result"))
			}
			q := j.New("op", name, "args", args, "context", row.Get("context"), "directory", filepath.Join(root, "users", stringValue(row.Get("user")), "chats"), "now", float64(1700000000000), "callId", row.Get("label"), "toolInvocation", j.New("name", name, "user", row.Get("user")))
			reply := h.beginThoughtTool(context.Background(), q)
			var original *j.Object
			for _, v := range values(row.Get("calls")) {
				call := objectValue(v)
				if call.Get("method") != "state" {
					original = call
					break
				}
			}
			if original == nil {
				expected := objectValue(row.Get("expected"))
				if reply.Get("error") != expected.Get("error") || objectValue(reply.Get("next")).Get("completed") == nil {
					t.Fatalf("Got %s; predecessor %s", j.Encode(reply), j.Encode(expected))
				}
				return
			}
			fields := objectValue(objectValue(reply.Get("next")).Get("thoughtFields"))
			command := original.Get("method")
			if command == "start" {
				command = "prepare-start"
			}
			if reply.Get("error") != nil || fields.Get("command") != command {
				t.Fatalf("Got %s; original calls %s", j.Encode(reply), j.Encode(row.Get("calls")))
			}
			for _, field := range []string{"id", "content", "text"} {
				if original.Has(field) && fields.Get(field) != original.Get(field) {
					t.Fatalf("Lost original %s: %s", field, j.Encode(reply))
				}
			}
			if command == "prepare-start" {
				originalContext := objectValue(original.Get("context"))
				for _, field := range []string{"sessionId", "messageId", "invocationId"} {
					if fields.Get(field) != originalContext.Get(field) {
						t.Fatalf("Lost original %s: %s", field, j.Encode(reply))
					}
				}
			}
		})
	}
}

func seedThoughtSource(t *testing.T, root, content string) *j.Object {
	t.Helper()
	directory := filepath.Join(root, "users", "user-1", "chats")
	message := j.New("id", float64(1), "session_id", "origin", "role", "assistant", "created_at", float64(1700000000000), "state", "final", "finalized_at", float64(1700000000000), "content", j.New("version", float64(1), "parts", []any{j.New("type", "tool_call", "id", "thought-call", "name", "inner_thought_start", "args", j.New("content", content))}))
	if _, err := conversations.Write(directory, thoughtChat("origin", j.New(), []any{message}), true, "", ""); err != nil {
		t.Fatal(err)
	}
	return j.New("sessionId", "origin", "messageId", float64(1), "invocationId", "origin-run:thought-call", "callId", "private-start", "now", float64(1700000000000), "profile", "chat")
}

func thoughtStateForTest(t *testing.T, h *Handler, id string) *j.Object {
	t.Helper()
	reply := h.conversationToolCall(j.New("action", "thought", "command", "state", "directory", filepath.Join(h.root, "users", "clara", "chats"), "id", id))
	if reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	return objectValue(reply.Get("result"))
}

func TestThoughtToolLifecycleUsesCanonicalOwnerAndSurvivesPublicationRepair(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	content := " Original private thought 🌿 "
	fields := seedThoughtSource(t, root, content)
	failPublication := false
	acceptedReturn := false
	effect := func(_ context.Context, action, user string, raw any) (any, error) {
		switch action {
		case "domainObservations":
			observation := objectValue(raw)
			pending := objectValue(observation.Get("pending"))
			if pending.Get("stage") == "thought-notify" && pending.Get("op") == "inner_thought_return" {
				acceptedReturn = true
			}
			if acceptedReturn && failPublication && observation.Has("conversation") && !observation.Has("pending") {
				return nil, errors.New("Native publication temporarily unavailable")
			}
			return nil, nil
		case "conversationChanges":
			t.Fatal("Private/source publication delegated to Node")
		}
		return nil, errors.New("Unexpected callback " + action)
	}
	h := New(root, app, "user-1", effect)
	thinkingWakeFixture(h)
	defer h.Close()
	start := invokeUntilCompleted(t, h, context.Background(), "user-1", "inner_thought_start", j.New("content", content), fields)
	if start.Get("error") != nil {
		t.Fatal(string(j.Encode(start)))
	}
	result := objectValue(start.Get("result"))
	id := stringValue(objectValue(result.Get("data")).Get("session_id"))
	if result.Get("text") != "Thought saved for private reflection." || id == "" {
		t.Fatal(string(j.Encode(start)))
	}
	private := filepath.Join(root, "users", "clara", "chats")
	row := h.conversations.Call(j.New("op", "read", "directory", private, "id", id), nil)
	chat := objectValue(objectValue(row.Get("value")).Get("chat"))
	if len(values(chat.Get("messages"))) != 1 || !strings.Contains(string(j.Encode(chat)), content) {
		t.Fatal("Private prompt changed", string(j.Encode(chat)))
	}
	privateContext := j.New("profile", "inner_thought", "sessionId", id, "callId", "return-once", "now", float64(1700000001000))
	source := invokeUntilCompleted(t, h, context.Background(), "clara", "inner_thought_source", j.New(), privateContext.Copy().Merge(j.New("callId", "source-read")))
	if source.Get("error") != nil || objectValue(source.Get("result")).Get("text") != "assistant: " {
		t.Fatal(string(j.Encode(source)))
	}
	<-h.thinking.wake[0]
	failPublication = true
	request := h.InvokeTool(context.Background(), "clara", "inner_thought_return", j.New("content", " Selected reflection "), privateContext)
	prepared := objectValue(request.Get("next"))
	accepted := h.InvokeTool(context.Background(), "clara", "inner_thought_return", nil, j.New("next", prepared))
	frame := objectValue(accepted.Get("next"))
	if frame.Get("stage") != "thought-notify" || thoughtStateForTest(t, h, id).Get("status") != "returned" {
		t.Fatal("Return not accepted before subscription", string(j.Encode(accepted)))
	}
	waiting := h.InvokeTool(context.Background(), "clara", "inner_thought_return", nil, j.New("next", frame))
	if waiting.Get("error") == nil || objectValue(waiting.Get("next")).Get("completed") != nil {
		t.Fatal("Failed publication was settled", string(j.Encode(waiting)))
	}
	sourcePath, _ := conversations.Path(filepath.Join(root, "users", "user-1", "chats"), "origin")
	acceptedBytes, err := os.ReadFile(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	h.Close()
	h2 := New(root, app, "user-1", effect)
	wake := thinkingWakeFixture(h2)
	defer h2.Close()
	failPublication = false
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	recovered := invokeUntilCompleted(t, h2, cancelled, "clara", "inner_thought_return", j.New("content", "Must not replace accepted reflection"), j.New("next", waiting.Get("next")))
	if recovered.Get("error") != nil || objectValue(recovered.Get("result")).Get("text") != "Reflection saved for the originating conversation; private session archived." {
		t.Fatal(string(j.Encode(recovered)))
	}
	after, err := os.ReadFile(sourcePath)
	if err != nil || string(after) != string(acceptedBytes) {
		t.Fatal("Publication retry rewrote accepted source", err)
	}
	if wake() != 1 {
		t.Fatal("Private/source publication did not wake the native owner")
	}
	<-h2.thinking.wake[0]
	replay := h2.InvokeTool(cancelled, "clara", "inner_thought_return", nil, j.New("next", recovered.Get("next")))
	if !j.DeepEqual(replay.Get("result"), recovered.Get("result")) || wake() != 0 {
		t.Fatal("Completed replay republished or changed result")
	}
	origin := h2.conversations.Call(j.New("op", "read", "directory", filepath.Join(root, "users", "user-1", "chats"), "id", "origin"), nil)
	entries := values(objectValue(objectValue(objectValue(objectValue(origin.Get("value")).Get("chat")).Get("metadata")).Get("meta")).Get("innerContributions"))
	if len(entries) != 1 || objectValue(entries[0]).Get("text") != " Selected reflection " {
		t.Fatal("Lost accepted reflection", string(j.Encode(origin)))
	}
}

func TestThoughtResumeDoesNotRepeatMutationAfterAcceptedResumeAndListFailure(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	content := "Private resume"
	fields := seedThoughtSource(t, root, content)
	effect := func(context.Context, string, string, any) (any, error) { return nil, nil }
	h := New(root, app, "user-1", effect)
	defer h.Close()
	started := invokeUntilCompleted(t, h, context.Background(), "user-1", "inner_thought_start", j.New("content", content), fields)
	id := stringValue(objectValue(objectValue(started.Get("result")).Get("data")).Get("session_id"))
	directory := filepath.Join(root, "users", "clara", "chats")
	update := func(owner *Handler, patch *j.Object) {
		reply := owner.conversationToolCall(j.New("action", "thought", "command", "update", "directory", directory, "id", id, "patch", patch, "now", float64(1700000001000)))
		if reply.Get("error") != nil {
			t.Fatal(string(j.Encode(reply)))
		}
	}
	update(h, j.New("status", "paused", "failures", float64(3), "lastRunId", "old-run", "pauseReason", "Technical failure"))
	prepared := h.InvokeTool(context.Background(), "clara", "inner_thought_sessions", j.New("session_id", id), j.New("callId", "resume-once", "profile", "inner_autonomy"))
	accepted := h.InvokeTool(context.Background(), "clara", "inner_thought_sessions", nil, j.New("next", prepared.Get("next")))
	if objectValue(accepted.Get("next")).Get("thoughtListAfter") != true || thoughtStateForTest(t, h, id).Get("status") != "active" {
		t.Fatal(string(j.Encode(accepted)))
	}
	// Later work may update counters before the list/notification has repaired.
	update(h, j.New("status", "paused", "failures", float64(2), "lastRunId", "newer-run", "pauseReason", "Newer failure"))
	h.Close()
	for _, retained := range []any{prepared.Get("next"), accepted.Get("next")} {
		replacement := New(root, app, "user-1", effect)
		recovered := invokeUntilCompleted(t, replacement, context.Background(), "clara", "inner_thought_sessions", nil, j.New("next", retained))
		state := thoughtStateForTest(t, replacement, id)
		replacement.Close()
		if recovered.Get("error") != nil || state.Get("failures") != float64(2) || state.Get("status") != "paused" || !strings.Contains(stringValue(objectValue(recovered.Get("result")).Get("text")), "Newer failure") {
			t.Fatal("Resume replay reset later work", string(j.Encode(recovered)), string(j.Encode(state)))
		}
	}
}

func TestThoughtCreationReconcilesLostReceiptWithoutRereadingRemovedSource(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	content := "Accepted private intent"
	fields := seedThoughtSource(t, root, content)
	effect := func(context.Context, string, string, any) (any, error) { return nil, nil }
	h := New(root, app, "user-1", effect)
	defer h.Close()
	plan := h.InvokeTool(context.Background(), "user-1", "inner_thought_start", j.New("content", content), fields)
	prepared := h.InvokeTool(context.Background(), "user-1", "inner_thought_start", nil, j.New("next", plan.Get("next")))
	accepted := h.InvokeTool(context.Background(), "user-1", "inner_thought_start", nil, j.New("next", prepared.Get("next")))
	acceptedResult := objectValue(objectValue(objectValue(accepted.Get("next")).Get("thoughtReply")).Get("result"))
	id := stringValue(objectValue(acceptedResult.Get("data")).Get("session_id"))
	if id == "" {
		t.Fatal(string(j.Encode(accepted)))
	}
	path, err := conversations.Path(filepath.Join(root, "users", "clara", "chats"), id)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	origin, err := conversations.Path(filepath.Join(root, "users", "user-1", "chats"), "origin")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(origin, origin+".held"); err != nil {
		t.Fatal(err)
	}
	h.Close()
	replacement := New(root, app, "user-1", effect)
	defer replacement.Close()
	// The host retained the prepared intent but lost the accepted reply. Reuse
	// that exact frame rather than the newer publication-only continuation.
	recovered := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "inner_thought_start", nil, j.New("next", prepared.Get("next")))
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(before) || !j.DeepEqual(recovered.Get("result"), acceptedResult) {
		t.Fatal("Lost creation receipt replaced or rejected accepted private work", string(j.Encode(recovered)), err)
	}
	if _, err := os.Stat(origin); !os.IsNotExist(err) {
		t.Fatal("Source absence was overwritten", err)
	}
}
