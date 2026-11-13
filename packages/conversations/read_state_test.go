package conversations

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func readStateFixture(t *testing.T) (string, []any) {
	t.Helper()
	root := t.TempDir()
	chat := testChat()
	messages := []any{}
	pending := New()
	for i, text := range []string{"First answer", "Offscreen answer"} {
		message := New("id", i+1, "session_id", "chat", "role", "assistant", "state", "final", "created_at", 1000,
			"content", New("version", 1, "parts", []any{New("type", "text", "text", text)}))
		messages = append(messages, message)
		pending.Set(string(Encode(i+1)), chatRunReplyToken(message))
	}
	chat.Set("messages", messages)
	chat.Set("state", New("read", New("version", 1, "throughId", 0, "pending", pending)))
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	return root, messages
}

func TestReadAcknowledgementPreservesStaleAndOffscreenReplies(t *testing.T) {
	root, messages := readStateFixture(t)
	c := autonomyClient{t: t}
	old := chatRunReplyToken(obj(messages[0]))
	row, _ := Read(root, "chat")
	chat := obj(clone(row.Get("chat")))
	first := obj(arr(chat.Get("messages"))[0])
	first.Set("content", New("version", 1, "parts", []any{New("type", "text", "text", "New version")}))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint")), true); err != nil {
		t.Fatal(err)
	}
	stale := New("id", "1", "token", old)
	if result := obj(c.ok("read-state", New("command", "acknowledge", "directory", root, "sessionId", "chat", "receipts", []any{stale}))); len(arr(result.Get("read"))) != 0 {
		t.Fatal("stale reply acknowledged", result)
	}
	second := New("id", "2", "token", chatRunReplyToken(obj(messages[1])))
	result := obj(c.ok("read-state", New("command", "acknowledge", "directory", root, "sessionId", "chat", "receipts", []any{second})))
	if len(arr(result.Get("read"))) != 1 || result.Get("changed") != true {
		t.Fatal(result)
	}
	pending := obj(c.ok("read-state", New("command", "pending", "directory", root, "sessionId", "chat")))
	if len(pending.Keys()) != 1 || pending.Get("1") != chatRunReplyToken(first) {
		t.Fatal("offscreen or updated reply lost", pending)
	}
	before := chatRunTestBytes(t, root)
	c.ok("read-state", New("command", "acknowledge", "directory", root, "sessionId", "chat", "receipts", []any{second}, "recovering", true))
	if string(before) != string(chatRunTestBytes(t, root)) {
		t.Fatal("lost acknowledgement replay rewrote the conversation")
	}
	row, _ = Read(root, "chat")
	if obj(obj(row.Get("chat")).Get("metadata")).Get("updated_at") != float64(1000) {
		t.Fatal("read acknowledgement changed conversation time")
	}
}

func TestReadAcknowledgementsShareTheCanonicalWriter(t *testing.T) {
	root, messages := readStateFixture(t)
	var workers sync.WaitGroup
	for _, value := range messages {
		message := obj(value)
		workers.Go(func() {
			c := autonomyClient{t: t}
			c.ok("read-state", New("command", "acknowledge", "directory", root, "sessionId", "chat", "receipts", []any{New("id", message.Get("id"), "token", chatRunReplyToken(message))}))
		})
	}
	workers.Wait()
	c := autonomyClient{t: t}
	if pending := obj(c.ok("read-state", New("command", "pending", "directory", root, "sessionId", "chat"))); len(pending.Keys()) != 0 {
		t.Fatal("one acknowledgement overwrote another", pending)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || entries[0].Name() != "chat.md" {
		t.Fatal("read state added another artifact", entries, err)
	}
}

func TestPreparedMutationsPreserveConcurrentReadAcknowledgements(t *testing.T) {
	for _, command := range []string{"append", "session-update", "reaction", "clear", "replace"} {
		t.Run(command, func(t *testing.T) {
			root, messages := readStateFixture(t)
			c := autonomyClient{t: t}
			fields := New("directory", root, "sessionId", "chat", "command", command, "now", 12000,
				"role", "user", "content", "New input", "changes", New("name", "Manual name"),
				"messageId", 1, "type", "heart", "messages", []any{New("id", 1, "role", "assistant", "content", obj(messages[0]).Get("content"))})
			prepared := obj(obj(c.ok("prepare-mutation", fields)).Get("request"))
			c.ok("read-state", New("command", "acknowledge", "directory", root, "sessionId", "chat",
				"receipts", []any{New("id", 1, "token", chatRunReplyToken(obj(messages[0])))}))
			result := obj(c.ok("mutation", prepared))
			if result.Get("value") == nil || result.Get("value") == false {
				t.Fatal("read acknowledgement rejected prepared mutation", string(Encode(result)))
			}
			if command == "append" || command == "session-update" || command == "reaction" {
				row, err := Read(root, "chat")
				if err != nil {
					t.Fatal(err)
				}
				state, err := conversationReadState(obj(row.Get("chat")))
				if err != nil || num(state.Get("throughId")) != 1 || obj(state.Get("pending")).Has("1") || !obj(state.Get("pending")).Has("2") {
					t.Fatal("mutation lost the acknowledgement or offscreen unread reply", string(Encode(state)), err)
				}
			}
		})
	}
}

func TestPreparedAppendStillRejectsConcurrentContentChanges(t *testing.T) {
	for _, change := range []string{"message", "metadata", "state", "clear", "delete"} {
		t.Run(change, func(t *testing.T) {
			root, _ := readStateFixture(t)
			c := autonomyClient{t: t}
			prepared := obj(obj(c.ok("prepare-mutation", New("directory", root, "sessionId", "chat", "command", "append", "now", 12000, "role", "user", "content", "Stale input"))).Get("request"))
			if change == "clear" || change == "delete" {
				target := obj(obj(c.ok("prepare-mutation", New("directory", root, "sessionId", "chat", "command", change, "now", 11000))).Get("request"))
				c.ok("mutation", target)
			} else {
				row, err := Read(root, "chat")
				if err != nil {
					t.Fatal(err)
				}
				chat := obj(clone(row.Get("chat")))
				switch change {
				case "message":
					obj(arr(chat.Get("messages"))[0]).Set("content", queueContent("Changed answer"))
				case "metadata":
					obj(chat.Get("metadata")).Set("name", "Newer manual name")
				case "state":
					chat.Ensure("state").Set("other-accepted-work", New("id", "newer"))
				}
				if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
			}
			var before []byte
			if change != "delete" {
				before = chatRunTestBytes(t, root)
			}
			reply := c.call("mutation", prepared)
			if change != "delete" && !reply.Has("error") || change == "delete" && obj(reply.Get("value")).Get("value") != nil {
				t.Fatal("stale append accepted", string(Encode(reply)))
			}
			if change == "delete" {
				if _, err := os.Stat(filepath.Join(root, "chat.md")); !os.IsNotExist(err) {
					t.Fatal("stale append recreated deleted conversation", err)
				}
			} else if string(before) != string(chatRunTestBytes(t, root)) {
				t.Fatal("stale append changed canonical data")
			}
		})
	}
}

func TestReadStateDamageAndUnavailableStorageNeverBecomeEmpty(t *testing.T) {
	root, _ := readStateFixture(t)
	c := autonomyClient{t: t}
	q := New("command", "pending", "directory", root, "sessionId", "chat")
	c.ok("read-state", q)
	moved := root + "-unavailable"
	if err := os.Rename(root, moved); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(moved, root) })
	if result := c.call("read-state", q); !result.Has("error") || result.Get("storage") != true {
		t.Fatal("unavailable original became empty", result)
	}
	if err := os.Rename(moved, root); err != nil {
		t.Fatal(err)
	}
	row, _ := Read(root, "chat")
	chat := obj(clone(row.Get("chat")))
	chat.Ensure("state").Set("read", New("version", 99))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "chat.md")
	before, _ := os.ReadFile(path)
	if result := c.call("read-state", q); result.Get("error") != "Invalid chat read state; the saved record has been preserved" {
		t.Fatal("damaged cursor accepted", result)
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("damaged cursor was overwritten")
	}
}

func TestReadTokensFollowPublicOutputAndPreserveUnchangedReasoning(t *testing.T) {
	message := New("id", 1, "session_id", "chat", "role", "assistant", "state", "final", "content", queueContent("<think>old</think>Public answer"))
	original := chatRunReplyToken(message)
	message.Set("content", queueContent("<think>corrected reasoning</think>Public answer"))
	if original == nil || chatRunReplyToken(message) != original {
		t.Fatal("private reasoning changed public receipt")
	}
	obj(message.Get("content")).Set("parts", append(arr(obj(message.Get("content")).Get("parts")), New("type", "image", "assetId", "image", "filename", "image.png", "mimeType", "image/png")))
	if chatRunReplyToken(message) == original {
		t.Fatal("delayed media did not change public receipt")
	}
	for _, parts := range [][]any{
		{New("type", "text", "text", "<think>Still "), New("type", "text", "text", "thinking</think>")},
		{New("type", "tool_call", "id", "call", "name", "read_file", "args", New()), New("type", "tool_result", "id", "call", "name", "read_file", "result", "Done")},
	} {
		message.Set("content", New("version", 2, "parts", parts))
		if chatRunReplyToken(message) != nil {
			t.Fatal("internal activity marked as public output")
		}
	}
	for _, literal := range []string{"[calling tools: read_file]", "```html\n<think>literal code</think>\n```"} {
		message.Set("content", queueContent(literal))
		if chatRunReplyToken(message) == nil {
			t.Fatal("literal user-visible text ignored")
		}
	}
	for _, changes := range []*Object{New("role", "user"), New("state", "streaming")} {
		if chatRunReplyToken(message.Copy().Merge(changes)) != nil {
			t.Fatal("non-final assistant output flagged")
		}
	}
}
