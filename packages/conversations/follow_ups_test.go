package conversations

import (
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func followUpTestChat() *Object {
	chat := testChat()
	messages := arr(chat.Get("messages"))
	chat.Set("messages", append(messages, New("id", 2, "session_id", "chat", "role", "assistant", "state", "final", "created_at", 1000, "content", New("version", 1, "parts", []any{New("type", "text", "text", "Take your time 🌿")}))))
	chat.Set("state", New("runs", New("source", New("id", "source", "refId", "chat", "createdAt", 1000, "updatedAt", 2000, "status", "done"))))
	return chat
}
func followUpTestChoice(t *testing.T, c *autonomyClient, root string) {
	t.Helper()
	c.ok("follow-up", New("command", "request", "directory", root, "id", "chat", "messageId", 2, "invocationId", "choice", "seconds", 0, "run", New("id", "source", "status", "running", "assistantMessageId", 2, "createdAt", 1000)))
}
func followUpTestRoot(t *testing.T) (string, string) {
	t.Helper()
	root := jobTestRoot(t)
	chats := filepath.Join(filepath.Dir(root), "chats")
	document, err := Read(chats, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := followUpTestChat()
	obj(chat.Get("metadata")).Set("revision", obj(obj(document.Get("chat")).Get("metadata")).Get("revision"))
	if _, err = Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	followUpTestChoice(t, &c, chats)
	return root, chats
}
func TestFollowUpCanonicalWritesInvalidateWithoutMutatingCaller(t *testing.T) {
	for _, change := range []string{"edit", "remove", "reply", "queue", "archive", "internal", "receipt", "clear"} {
		t.Run(change, func(t *testing.T) {
			root := t.TempDir()
			if _, err := Write(root, followUpTestChat(), true, "", ""); err != nil {
				t.Fatal(err)
			}
			c := autonomyClient{t: t}
			followUpTestChoice(t, &c, root)
			document, _ := Read(root, "chat")
			chat := obj(clone(document.Get("chat")))
			messages := arr(chat.Get("messages"))
			switch change {
			case "clear":
				chat.Del("state")
			case "queue":
				obj(chat.Get("state")).Set("queue", New("1", New("id", 1, "session_id", "chat", "status", "queued")))
			case "edit":
				obj(obj(messages[1]).Get("content")).Set("parts", []any{New("type", "text", "text", "Edited")})
			case "remove":
				chat.Set("messages", messages[:1])
			case "reply":
				chat.Set("messages", append(messages, New("id", 3, "session_id", "chat", "role", "user", "state", "final", "created_at", 3000, "content", New("version", 1, "parts", []any{New("type", "text", "text", "I am back")}))))
			case "archive":
				obj(chat.Get("metadata")).Set("archived_at", 3000)
			case "internal":
				obj(obj(chat.Get("metadata")).Get("meta")).Set("system", New("kind", "inner_thought", "ownerUserId", "clara"))
			case "receipt":
				parts := arr(obj(obj(messages[1]).Get("content")).Get("parts"))
				obj(obj(messages[1]).Get("content")).Set("parts", append(parts, New("type", "tool_result", "id", "late", "name", "read_doc", "result", "Observation")))
			}
			before := string(Encode(chat))
			receipt, err := Write(root, chat, false, "", str(document.Get("fingerprint")))
			if err != nil {
				t.Fatal(err)
			}
			if string(Encode(chat)) != before {
				t.Fatal("writer changed caller's document")
			}
			stored, _ := Read(root, "chat")
			row, err := followUpValue(obj(stored.Get("chat")))
			expected := "cancelled"
			if change == "receipt" {
				expected = "pending"
			}
			if err != nil || row.Get("status") != expected {
				t.Fatalf("invalid policy result %s: %v", Encode(row), err)
			}
			if change != "receipt" && !strings.Contains(string(Encode(receipt.Get("canonical"))), "cancelled") {
				t.Fatal("canonical response omitted invalidation")
			}
			if change == "archive" {
				// Even a native caller supplying the latest revision cannot revive
				// the same cancelled choice from an older conversation snapshot.
				restored := obj(clone(document.Get("chat")))
				// Identity follows the invocation, not JSON key order or stale seconds.
				obj(obj(restored.Get("state")).Get("followUp")).Set("requests", []any{New("seconds", 60, "id", "choice")})
				obj(restored.Get("metadata")).Set("revision", receipt.Get("revision"))
				if _, err = Write(root, restored, false, "", str(stored.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
				stored, _ = Read(root, "chat")
				row, _ = followUpValue(obj(stored.Get("chat")))
				if row.Get("status") != "cancelled" {
					t.Fatal("native restore revived a cancelled choice")
				}
			}
		})
	}
}
func TestFollowUpUnavailableAndDamagedRecordsDoNotReplaceWork(t *testing.T) {
	root := t.TempDir()
	if _, err := Write(root, followUpTestChat(), true, "", ""); err != nil {
		t.Fatal(err)
	}
	c := autonomyClient{t: t}
	followUpTestChoice(t, &c, root)
	path := filepath.Join(root, "chat.md")
	original, _ := os.ReadFile(path)
	if err := os.Rename(path, path+".retained"); err != nil {
		t.Fatal(err)
	}
	result := obj(c.ok("follow-up", New("command", "pending", "directory", root)))
	if len(arr(result.Get("errors"))) != 1 {
		t.Fatal("missing accepted choice was treated as an empty schedule")
	}
	if reply := c.call("follow-up", New("command", "read", "directory", root, "id", "chat")); !reply.Has("error") {
		t.Fatal("missing accepted choice acknowledged")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("missing conversation replaced")
	}
	if err := os.Rename(path+".retained", path); err != nil {
		t.Fatal(err)
	}
	document, _ := Read(root, "chat")
	missing := obj(clone(document.Get("chat")))
	obj(missing.Get("state")).Del("followUp")
	text, err := Serialize(missing)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := c.call("follow-up", New("command", "read", "directory", root, "id", "chat")); !reply.Has("error") {
		t.Fatal("missing accepted record acknowledged as an empty schedule")
	}
	result = obj(c.ok("follow-up", New("command", "pending", "directory", root)))
	if len(arr(result.Get("errors"))) != 1 {
		t.Fatal("missing accepted record silently omitted")
	}
	if err = os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []any{false, 0, "bad", New("status", "pending"), []any{}} {
		document, err := Read(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		chat := obj(clone(document.Get("chat")))
		obj(chat.Get("state")).Set("followUp", bad)
		if _, err = Write(root, chat, false, "", str(document.Get("fingerprint"))); err != nil {
			t.Fatal(err)
		}
		before, _ := os.ReadFile(path)
		if c.ok("follow-up", New("command", "available", "directory", root, "id", "chat")) != true {
			t.Fatal("damaged follow-up state blocked ordinary tool discovery")
		}
		fields := New("command", "request", "directory", root, "id", "chat", "messageId", 2, "invocationId", "replacement", "seconds", 60)
		fields.Set("run", New("id", "source", "status", "running", "assistantMessageId", 2, "createdAt", 1000))
		if reply := c.call("follow-up", fields); !reply.Has("error") {
			t.Fatal("damaged choice replaced")
		}
		result = obj(c.ok("follow-up", New("command", "pending", "directory", root)))
		if len(arr(result.Get("errors"))) != 1 {
			t.Fatal("damaged choice silently omitted")
		}
		after, _ := os.ReadFile(path)
		if string(before) != string(after) {
			t.Fatal("damaged record overwritten")
		}
		if err = os.WriteFile(path, original, 0600); err != nil {
			t.Fatal(err)
		}
	}
}
func TestFollowUpMissingSourceAndStaleSavePreserveAcceptedChoice(t *testing.T) {
	root, chats := followUpTestRoot(t)
	before, _ := Read(chats, "chat")
	current := obj(clone(before.Get("chat")))
	obj(obj(current.Get("state")).Get("runs")).Del("source")
	if _, err := Write(chats, current, false, "", str(before.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	reply, err := jobTestRequest(root, "followUpPlan", New("sessionId", "chat"))
	if err == nil && !reply.Has("error") {
		t.Fatal("missing source run acknowledged")
	}
	after, _ := Read(chats, "chat")
	row, _ := followUpValue(obj(after.Get("chat")))
	if row.Get("status") != "pending" {
		t.Fatal("missing source cancelled accepted work")
	}
	stale := row.Copy()
	stale.Set("status", "cancelled")
	if err := followUpSave(chats, before, stale); err == nil {
		t.Fatal("stale policy snapshot overwrote newer state")
	}
}

func TestFollowUpPersistedRunningWorkWaitsForNormalRecovery(t *testing.T) {
	root, chats := followUpTestRoot(t)
	for _, runId := range []string{"source", "continuation"} {
		document, _ := Read(chats, "chat")
		chat := obj(clone(document.Get("chat")))
		runs := obj(obj(chat.Get("state")).Get("runs"))
		runs.Set(runId, New("id", runId, "refId", "chat", "createdAt", 1500, "updatedAt", 2000, "status", "running"))
		if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
			t.Fatal(err)
		}
		result := obj(jobTestValue(t, root, "followUpPlan", New("sessionId", "chat")))
		if result.Has("run") {
			t.Fatal("admitted work before normal run recovery")
		}
		document, _ = Read(chats, "chat")
		row, _ := followUpValue(obj(document.Get("chat")))
		if row.Get("status") != "pending" || row.Get("dueAt") != nil {
			t.Fatal("unfinished source was cancelled or armed")
		}
		chat = obj(clone(document.Get("chat")))
		obj(obj(obj(chat.Get("state")).Get("runs")).Get(runId)).Set("status", "done")
		if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
			t.Fatal(err)
		}
	}
	result := obj(jobTestValue(t, root, "followUpPlan", New("sessionId", "chat")))
	if !result.Has("run") {
		t.Fatal("normal recovery did not resume accepted work")
	}
}

func TestFollowUpDamagedCompletionFactsRetainChoice(t *testing.T) {
	for _, damage := range []string{"missing-time", "unknown-outcome", "broken-queue", "unknown-input", "foreign-input", "foreign-registration", "foreign-source"} {
		t.Run(damage, func(t *testing.T) {
			root, chats := followUpTestRoot(t)
			document, _ := Read(chats, "chat")
			chat := obj(clone(document.Get("chat")))
			intact := obj(clone(chat))
			state := obj(chat.Get("state"))
			switch damage {
			case "missing-time":
				obj(obj(state.Get("runs")).Get("source")).Del("updatedAt")
			case "unknown-outcome":
				obj(obj(state.Get("runs")).Get("source")).Del("status")
			case "unknown-input":
				state.Set("queue", New("1", New("id", 1, "status", "unknown", "session_id", "chat")))
			case "foreign-input":
				state.Set("queue", New("1", New("id", 1, "status", "queued", "session_id", "foreign")))
			case "foreign-registration":
				obj(state.Get("followUp")).Set("status", "claimed")
				obj(state.Get("followUp")).Set("runId", "lost")
				obj(state.Get("runs")).Set("lost", New("id", "lost", "refId", "foreign"))
			case "foreign-source":
				obj(obj(state.Get("runs")).Get("source")).Set("refId", "foreign")
			}
			if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			path, _ := Path(chats, "chat")
			if damage == "broken-queue" {
				text, _ := os.ReadFile(path)
				text = []byte(strings.Replace(string(text), "<!-- clara:state -->\n{", "<!-- clara:state -->\n{\"queue\":false,", 1))
				if err := os.WriteFile(path, text, 0600); err != nil {
					t.Fatal(err)
				}
			}
			before, _ := os.ReadFile(path)
			reply, err := jobTestRequest(root, "followUpPlan", New("sessionId", "chat"))
			if err == nil && !reply.Has("error") {
				t.Fatal("damaged completion facts admitted or discarded accepted work")
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("damaged completion facts changed accepted choice")
			}
			current, _ := Read(chats, "chat")
			obj(intact.Get("metadata")).Set("revision", obj(obj(current.Get("chat")).Get("metadata")).Get("revision"))
			obj(intact.Get("state")).Set("followUp", obj(obj(current.Get("chat")).Get("state")).Get("followUp"))
			if _, err = Write(chats, intact, false, "", str(current.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			result := obj(jobTestValue(t, root, "followUpPlan", New("sessionId", "chat")))
			if !result.Has("run") {
				t.Fatal("repair did not resume accepted choice")
			}
			if damage == "foreign-registration" && obj(result.Get("run")).Get("runId") != "lost" {
				t.Fatal("repair changed the accepted claim identity")
			}

		})
	}
}

func TestFollowUpCompletionAcceptsEquivalentNumericTimes(t *testing.T) {
	root, chats := followUpTestRoot(t)
	document, _ := Read(chats, "chat")
	chat := obj(clone(document.Get("chat")))
	source := obj(obj(obj(chat.Get("state")).Get("runs")).Get("source"))
	source.Del("refId")
	source.Set("createdAt", "1000")
	source.Set("updatedAt", "3000")
	if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	result := obj(jobTestValue(t, root, "followUpPlan", New("sessionId", "chat")))
	if !result.Has("run") {
		t.Fatal("equivalent numeric times blocked completion")
	}
	document, _ = Read(chats, "chat")
	row, _ := followUpValue(obj(document.Get("chat")))
	if row.Get("dueAt") != float64(3000) {
		t.Fatalf("completion time changed: %s", Encode(row))
	}
}

func TestPendingInputSharesFactsWithoutSharingCancellationPolicy(t *testing.T) {
	root, chats := followUpTestRoot(t)
	document, _ := Read(chats, "chat")
	chat := obj(clone(document.Get("chat")))
	// An older receipt has implicit ownership through its canonical conversation.
	obj(chat.Get("state")).Set("queue", New("1", New("id", 1, "status", "queued")))
	if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	facts := New("sessionId", "chat", "startedAt", 1000)
	if jobTestValue(t, root, "autonomyComplete", facts) != nil {
		t.Fatal("autonomy did not wait for input")
	}
	if jobTestValue(t, root, "thoughtPending", facts) != true {
		t.Fatal("private work did not wait for input")
	}
	if result := obj(jobTestValue(t, root, "followUpPlan", facts)); result.Has("run") {
		t.Fatal("foreground choice ignored accepted input")
	}
	document, _ = Read(chats, "chat")
	row, _ := followUpValue(obj(document.Get("chat")))
	if row.Get("status") != "cancelled" {
		t.Fatal("foreground choice was not cancelled")
	}
}

func TestFollowUpDoesNotCancelForTheInputThatStartedItsSourceTurn(t *testing.T) {
	root, chats := followUpTestRoot(t)
	document, _ := Read(chats, "chat")
	chat := obj(clone(document.Get("chat")))
	state := obj(chat.Get("state"))
	source := obj(obj(state.Get("runs")).Get("source"))
	source.Set("status", "running")
	state.Set("queue", New("1", New("id", 1, "status", "running", "session_id", "chat", "message_id", 1, "run_id", "source")))
	if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	document, _ = Read(chats, "chat")
	row, _ := followUpValue(obj(document.Get("chat")))
	if row.Get("status") != "pending" {
		t.Fatal("source input cancelled its own follow-up choice")
	}
	result := obj(jobTestValue(t, root, "followUpPlan", New("sessionId", "chat")))
	if result.Has("run") {
		t.Fatal("source input admitted before source completion")
	}
	document, _ = Read(chats, "chat")
	chat = obj(clone(document.Get("chat")))
	obj(obj(obj(chat.Get("state")).Get("runs")).Get("source")).Set("status", "done")
	if _, err := Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if result = obj(jobTestValue(t, root, "followUpPlan", New("sessionId", "chat"))); !result.Has("run") {
		t.Fatal("completed source input suppressed its follow-up")
	}
}

func TestFollowUpRequestKeepsEquivalentDelaysDefaultsAndInvocationReceipts(t *testing.T) {
	for _, row := range []struct {
		input   any
		seconds float64
	}{{nil, 30}, {-1, 30}, {math.NaN(), 30}, {math.Inf(1), 30}, {"bad", 30}, {true, 30}, {0, 0}, {0.25, 0.25}, {"2.5", 2.5}, {math.MaxFloat64, math.MaxFloat64}} {
		root := t.TempDir()
		if _, err := Write(root, followUpTestChat(), true, "", ""); err != nil {
			t.Fatal(err)
		}
		c := autonomyClient{t: t}
		request := New("command", "request", "directory", root, "id", "chat", "messageId", 2, "invocationId", "choice", "seconds", row.input, "run", New("id", "source", "status", "running", "assistantMessageId", 2, "createdAt", 1000))
		if value := c.ok("follow-up", request); value != row.seconds {
			t.Fatal("delay changed", row.input, value)
		}
		request.Set("seconds", 99)
		if value := c.ok("follow-up", request); value != row.seconds {
			t.Fatal("replayed invocation changed accepted delay", value)
		}
		document, err := Read(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		saved, err := followUpValue(obj(document.Get("chat")))
		if err != nil || saved.Get("dueAt") != nil || len(arr(saved.Get("requests"))) != 1 {
			t.Fatal("choice armed before whole turn or replayed", saved, err)
		}
	}
}
