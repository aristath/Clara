package conversations

import (
	"context"
	"errors"
	"testing"
)

func newThoughtChat(t *testing.T) string {
	t.Helper()
	chat := testChat()
	chat.Set("messages", append(arr(chat.Get("messages")), New("id", 2, "session_id", "chat", "role", "assistant", "created_at", 2000, "state", "final", "content", NormalizeContent("Original answer"))))
	root := t.TempDir()
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestLiveRunsNewThoughtAdmissionChecksCanonicalHistoryAndPrivacy(t *testing.T) {
	for _, condition := range []struct {
		name    string
		status  int
		message string
	}{
		{"newer-user", 409, "The last message must be Clara's completed response; refresh the chat"},
		{"removed-anchor", 409, "The last message must be Clara's completed response; refresh the chat"},
		{"archived", 400, "New thoughts are available in normal, unarchived chats"},
		{"internal", 400, "New thoughts are available in normal, unarchived chats"},
		{"locked", 423, "Session is locked"},
	} {
		t.Run(condition.name, func(t *testing.T) {
			root := newThoughtChat(t)
			row, err := Read(root, "chat")
			if err != nil {
				t.Fatal(err)
			}
			chat := obj(row.Get("chat"))
			switch condition.name {
			case "newer-user":
				chat.Set("messages", append(arr(chat.Get("messages")), New("id", 3, "session_id", "chat", "role", "user", "created_at", 3000, "state", "final", "content", NormalizeContent("Newer input"))))
			case "removed-anchor":
				chat.Set("messages", arr(chat.Get("messages"))[:1])
			case "archived":
				obj(chat.Get("metadata")).Set("archived_at", 3000)
			case "internal":
				obj(chat.Get("metadata")).Set("meta", New("system", New("kind", "worker", "jobId", "parent", "ownerUserId", "user-1")))
			case "locked":
				obj(chat.Get("metadata")).Set("meta", New("privacy", New("private", true)))
			}
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			before := string(chatRunTestBytes(t, root))
			h := NewLiveRuns(&Owner{}, LiveRunEffects{})
			t.Cleanup(h.Detach)
			reply := h.Call(context.Background(), New("command", "create", "userId", "user-1", "id", "thought", "directory", root, "sessionId", "chat", "newThoughtMessageId", 2))
			if reply.Get("status") != float64(condition.status) || reply.Get("error") != condition.message || reply.Has("code") || before != string(chatRunTestBytes(t, root)) {
				t.Fatal("canonical admission lost the public error or changed rejected history", reply)
			}
			if state, err := h.Snapshot("user-1", "thought"); err != nil || state != nil {
				t.Fatal("rejected admission retained its reservation", state, err)
			}
			liveCall(t, h, "create", "id", "healthy")
		})
	}
}

func TestLiveRunsAcceptedNewThoughtReplaysAfterLostObservationAndNewerEdits(t *testing.T) {
	root := newThoughtChat(t)
	owner := &Owner{}
	h := NewLiveRuns(owner, LiveRunEffects{Retain: func(context.Context, *Object) error { return errors.New("lost registration reply") }})
	query := New("command", "create", "userId", "user-1", "id", "thought", "directory", root, "sessionId", "chat", "newThoughtMessageId", 2)
	if reply := h.Call(context.Background(), query); reply.Get("storage") != true {
		t.Fatal("fixture did not lose the registration observation", reply)
	}
	h.Detach()
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	accepted := chatRunMessage(chat, "run:thought").Get("id")
	obj(chat.Get("metadata")).Set("meta", New("privacy", New("private", true)))
	chat.Set("messages", append(arr(chat.Get("messages")), New("id", num(accepted)+1, "session_id", "chat", "role", "user", "created_at", 3000, "state", "final", "content", NormalizeContent("Keep newer input"))))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	before := string(chatRunTestBytes(t, root))
	replacement := NewLiveRuns(owner, LiveRunEffects{})
	t.Cleanup(replacement.Detach)
	if reply := replacement.Call(context.Background(), query); reply.Has("error") {
		t.Fatal("accepted replay was rejected by its own assistant row or newer edit", reply)
	}
	state := liveSnapshot(t, replacement, "user-1", "thought")
	if state.Get("assistantMessageId") != accepted || before != string(chatRunTestBytes(t, root)) {
		t.Fatal("registration replay allocated a second reply or changed newer history", state)
	}
}

func TestLiveRunsAdmissionReportsMissingSession(t *testing.T) {
	h := NewLiveRuns(&Owner{}, LiveRunEffects{})
	t.Cleanup(h.Detach)
	reply := h.Call(context.Background(), New("command", "create", "userId", "user-1", "id", "missing", "directory", t.TempDir(), "sessionId", "missing"))
	if reply.Get("status") != float64(404) || reply.Get("error") != "Session not found" {
		t.Fatal("missing destination lost its public admission status", reply)
	}
}

func TestPrivateThoughtContinuationRequiresCanonicalActiveRunBinding(t *testing.T) {
	for _, condition := range []string{"accepted", "wrong-run", "wrong-user", "paused", "archived", "newer-input", "other-internal"} {
		t.Run(condition, func(t *testing.T) {
			root := newThoughtChat(t)
			row, err := Read(root, "chat")
			if err != nil {
				t.Fatal(err)
			}
			chat := obj(row.Get("chat"))
			metadata := obj(chat.Get("metadata"))
			meta := New("system", New("kind", "inner_thought", "ownerUserId", "clara"), "innerThought", New("status", "active", "lastRunId", "private-run"))
			metadata.Set("meta", meta)
			user, id := "clara", "private-run"
			switch condition {
			case "wrong-run":
				id = "forged"
			case "wrong-user":
				user = "user-1"
			case "paused":
				obj(meta.Get("innerThought")).Set("status", "paused")
			case "archived":
				metadata.Set("archived_at", 3000)
			case "other-internal":
				obj(meta.Get("system")).Merge(New("kind", "worker", "jobId", "other-job"))
			case "newer-input":
				chat.Set("messages", append(arr(chat.Get("messages")), New("id", 3, "session_id", "chat", "role", "user", "created_at", 3000, "state", "final", "content", NormalizeContent("A newer instruction"))))
			}
			if CheckNewThought(chat, float64(2)) == nil {
				t.Fatal("Public new-thought preflight admitted a private session")
			}
			if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			before := string(chatRunTestBytes(t, root))
			h := NewLiveRuns(&Owner{}, LiveRunEffects{})
			t.Cleanup(h.Detach)
			reply := h.Call(t.Context(), New("command", "create", "userId", user, "id", id, "directory", root, "sessionId", "chat", "newThoughtMessageId", 2))
			if condition == "accepted" {
				if reply.Has("error") {
					t.Fatal("Canonical private continuation rejected", reply)
				}
			} else if !reply.Has("error") || string(chatRunTestBytes(t, root)) != before {
				t.Fatal("Unbound private continuation changed history", reply)
			}
		})
	}
}
