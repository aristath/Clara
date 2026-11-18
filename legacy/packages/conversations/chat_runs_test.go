package conversations

import (
	"os"
	"testing"
)

func chatRunTestFrame(t *testing.T, c *autonomyClient, root string) *Object {
	t.Helper()
	value := obj(c.ok("chatRun", New("command", "create", "directory", root, "sessionId", "chat", "runId", "run", "now", 10000)))
	return New("directory", root, "sessionId", "chat", "runId", "run", "rootMessageId", value.Get("messageId"), "messageId", value.Get("messageId"), "messageCreatedAt", value.Get("createdAt"), "contentHash", value.Get("contentHash"), "now", 10000)
}
func chatRunTestRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	_, err := Write(root, testChat(), true, "", "")
	if err != nil {
		t.Fatal(err)
	}
	return root
}
func chatRunTestBytes(t *testing.T, root string) []byte {
	t.Helper()
	path, err := Path(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	value, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return value
}
func TestChatRunReconcilesEveryPublishedTransitionWithoutRepeatingIt(t *testing.T) {
	c := autonomyClient{t: t}
	root := chatRunTestRoot(t)
	frame := chatRunTestFrame(t, &c, root)
	initial := chatRunTestBytes(t, root)
	repeated := obj(c.ok("chatRun", New("command", "create", "directory", root, "sessionId", "chat", "runId", "run", "now", 10001)))
	if repeated.Get("messageId") != frame.Get("messageId") || string(initial) != string(chatRunTestBytes(t, root)) {
		t.Fatal("registration replay changed accepted work")
	}
	frame.Set("events", []any{New("type", "text", "text", "Saved partial"), New("type", "tool_result", "id", "accepted", "name", "fixture", "result", "Saved action")})
	frame.Set("command", "flush")
	reply := obj(c.ok("chatRun", frame))
	saved := chatRunTestBytes(t, root)
	c.ok("chatRun", frame)
	if string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("lost flush acknowledgement duplicated publication")
	}
	stale := frame.Copy()
	stale.Set("events", []any{New("type", "text", "text", "Older batch")})
	if !c.call("chatRun", stale).Has("error") || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("stale content overwrote the saved reply")
	}
	frame.Set("contentHash", reply.Get("contentHash"))
	frame.Set("command", "split")
	split := obj(c.ok("chatRun", frame))
	saved = chatRunTestBytes(t, root)
	if replay := obj(c.ok("chatRun", frame)); replay.Get("messageId") != split.Get("messageId") || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("split replay created another assistant row")
	}
	frame.Set("messageId", split.Get("messageId"))
	frame.Set("messageCreatedAt", split.Get("createdAt"))
	frame.Set("contentHash", split.Get("contentHash"))
	frame.Set("events", []any{New("type", "text", "text", "Final answer")})
	frame.Set("command", "finish")
	frame.Set("status", "done")
	c.ok("chatRun", frame)
	saved = chatRunTestBytes(t, root)
	c.ok("chatRun", frame)
	if string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("completion replay changed terminal work")
	}
	frame.Set("command", "flush")
	if !c.call("chatRun", frame).Has("error") || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("late streaming callback changed completed work")
	}
}
func TestChatRunColdRecoveryPreservesCanonicalPartialAndLiveCoreRuns(t *testing.T) {
	c := autonomyClient{t: t}
	root := chatRunTestRoot(t)
	frame := chatRunTestFrame(t, &c, root)
	frame.Set("command", "flush")
	frame.Set("events", []any{New("type", "text", "text", "Durable partial")})
	c.ok("chatRun", frame)
	saved := chatRunTestBytes(t, root)
	fresh := autonomyClient{t: t}
	fresh.ok("chatRun", New("command", "recover", "directory", root, "liveRunIds", []any{"run"}, "now", 11000))
	if string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("worker replacement interrupted a live Core run")
	}
	fresh.ok("chatRun", New("command", "recover", "directory", root, "liveRunIds", []any{}, "now", 12000))
	document, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(document.Get("chat"))
	message := messageByID(chat, frame.Get("messageId"))
	if message.Get("state") != "final" || str(obj(arr(obj(message.Get("content")).Get("parts"))[0]).Get("text")) != "Durable partial" || obj(obj(obj(chat.Get("state")).Get("runs")).Get("run")).Get("status") != "interrupted" {
		t.Fatal("cold recovery lost partial output or its interrupted status")
	}
	saved = chatRunTestBytes(t, root)
	fresh.ok("chatRun", New("command", "recover", "directory", root, "now", 13000))
	if string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("repeated recovery changed completed recovery")
	}
}
func TestChatRunRecoveryIsolatesUnreadableRunRecords(t *testing.T) {
	c := autonomyClient{t: t}
	root := chatRunTestRoot(t)
	chatRunTestFrame(t, &c, root)
	document, _ := Read(root, "chat")
	chat := obj(clone(document.Get("chat")))
	obj(obj(chat.Get("state")).Get("runs")).Set("run", New("id", "run", "refId", "chat", "status", "unreadable"))
	if _, err := Write(root, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	saved := chatRunTestBytes(t, root)
	healthy := testChat()
	obj(healthy.Get("metadata")).Set("id", "healthy")
	healthy.Set("state", New())
	healthy.Set("messages", []any{New("id", 1000, "session_id", "healthy", "role", "assistant", "content", New("version", 1, "parts", []any{New("type", "text", "text", "Other partial")}), "state", "streaming", "created_at", 1000)})
	if _, err := Write(root, healthy, true, "", ""); err != nil {
		t.Fatal(err)
	}
	result := obj(c.ok("chatRun", New("command", "recover", "directory", root, "now", 12000)))
	if len(arr(result.Get("diagnostics"))) != 1 || len(arr(result.Get("changed"))) != 1 || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("damaged state blocked or was overwritten by healthy recovery")
	}
}

func TestChatRunKeepsEmptyActionBearingRowsAndRejectsOtherRunDestinations(t *testing.T) {
	c := autonomyClient{t: t}
	root := chatRunTestRoot(t)
	frame := chatRunTestFrame(t, &c, root)
	row, _ := Read(root, "chat")
	chat := obj(clone(row.Get("chat")))
	message := messageByID(chat, frame.Get("messageId"))
	action := New("meta", New("id", "accepted", "owner", New("runId", "run"), "callId", "call"), "payloads", New("args.json", New("revision", 0, "value", New())))
	message.Set("actions", New("accepted", action))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	frame.Set("command", "finish")
	frame.Set("status", "done")
	c.ok("chatRun", frame)
	saved := chatRunTestBytes(t, root)
	row, _ = Read(root, "chat")
	message = messageByID(obj(row.Get("chat")), frame.Get("messageId"))
	if message.Get("state") != "final" || obj(message.Get("actions")).Get("accepted") == nil {
		t.Fatal("empty action-bearing row was removed")
	}
	other := obj(c.ok("chatRun", New("command", "create", "directory", root, "sessionId", "chat", "runId", "other", "now", 10000)))
	frame.Set("messageId", other.Get("messageId"))
	frame.Set("messageCreatedAt", other.Get("createdAt"))
	saved = chatRunTestBytes(t, root)
	if !c.call("chatRun", frame).Has("error") || string(saved) != string(chatRunTestBytes(t, root)) {
		t.Fatal("terminal replay accepted another run's row")
	}
}

func TestChatRunDoesNotRestoreDeletedConversation(t *testing.T) {
	c := autonomyClient{t: t}
	root := chatRunTestRoot(t)
	frame := chatRunTestFrame(t, &c, root)
	row, _ := Read(root, "chat")
	chat := queueDeletedChat(obj(row.Get("chat")))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	path, err := Path(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	frame.Set("command", "finish")
	frame.Set("status", "done")
	frame.Set("events", []any{New("type", "text", "text", "Late content")})
	if !c.call("chatRun", frame).Has("error") {
		t.Fatal("late completion restored deleted conversation")
	}
	after, err := os.ReadFile(path)
	if err != nil || string(before) != string(after) {
		t.Fatal("late completion changed deletion receipt")
	}
}

// Legacy on-disk records remain readable until explicit operator cleanup.
func queueDeletedChat(chat *Object) *Object {
	next := New("metadata", clone(chat.Get("metadata")), "messages", []any{})
	metadata := obj(next.Get("metadata"))
	metadata.Set("name", "")
	metadata.Set("meta", New("deleted", true))
	for _, value := range obj(obj(chat.Get("state")).Get("queue")).Values() {
		row := obj(value).Copy()
		row.Set("status", "done")
		row.Set("error", "Conversation history was edited")
		next = queueWithRow(next, row)
	}
	return next
}
