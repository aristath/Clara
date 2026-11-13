package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func documentTool(t *testing.T, owner *Owner, root, command string, args, extra *Object) *Object {
	t.Helper()
	q := New("op", "autonomy", "action", "tool-messages", "command", command, "directory", root, "userId", "user-1", "args", args).Merge(extra)
	reply := owner.Call(q, nil)
	if reply.Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	return obj(reply.Get("value"))
}

func TestConversationToolsRetainOriginalDirectoryAcrossOwnerLossAndReplacement(t *testing.T) {
	root, _ := readStateFixture(t)
	owner := &Owner{}
	args := New("message_ids", []any{float64(1)})
	ctx := New("context", New("sessionId", "chat"))
	if read := documentTool(t, owner, root, "read_chat_messages", args, ctx); read.Has("error") {
		t.Fatal(string(Encode(read)))
	}
	replacement := &Owner{}
	replacement.Observe(owner.Checkpoint())
	held := root + "-held"
	if err := os.Rename(root, held); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := os.Stat(held); err == nil {
			_ = os.RemoveAll(root)
			_ = os.Rename(held, root)
		}
	})
	for _, replaced := range []bool{false, true} {
		if replaced {
			if err := os.Mkdir(root, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, "chat.md"), []byte("A replacement must never become authoritative"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		for _, command := range []string{"read_chat_messages", "chat_list_files"} {
			if reply := documentTool(t, replacement, root, command, args, ctx); !reply.Has("error") || reply.Get("storage") != true {
				t.Fatal("unavailable original became empty/new data", replaced, command, string(Encode(reply)))
			}
		}
	}
	if err := os.RemoveAll(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(held, root); err != nil {
		t.Fatal(err)
	}
	if read := documentTool(t, replacement, root, "read_chat_messages", args, ctx); read.Has("error") || !strings.Contains(str(obj(read.Get("value")).Get("text")), "First answer") {
		t.Fatal("original source did not recover", string(Encode(read)))
	}
}

func TestConversationFileToolsKeepLocaleOrderAndExactUnicodePages(t *testing.T) {
	root := t.TempDir()
	owner := &Owner{}
	ids := []string{"_chat", "-chat", "a", "A", "a-1", "a_1", "a1", "A1", "b", "B", "b10", "b2", "0", "9"}
	for index, id := range ids {
		chat := testChat()
		metadata := obj(chat.Get("metadata"))
		metadata.Set("id", id)
		metadata.Set("name", "Shared searchable title")
		message := obj(arr(chat.Get("messages"))[0])
		message.Set("id", index+1)
		message.Set("session_id", id)
		message.Set("content", queueContent(strings.Repeat("🙂α", 600)))
		if _, err := Write(root, chat, true, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	listed := documentTool(t, owner, root, "chat_list_files", New(), nil)
	decoded, err := Decode([]byte(str(obj(listed.Get("value")).Get("text"))))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"_chat", "-chat", "0", "9", "a", "A", "a_1", "a-1", "a1", "A1", "b", "B", "b10", "b2"}
	rows := arr(decoded)
	if len(rows) != len(want) {
		t.Fatal("logical file list incomplete", string(Encode(listed)))
	}
	for i, id := range want {
		if obj(rows[i]).Get("path") != id+".md" {
			t.Fatal("logical locale order changed", string(Encode(rows)))
		}
	}
	found := documentTool(t, owner, root, "chat_search_files", New("query", "Shared searchable title", "limit", float64(2)), nil)
	decoded, err = Decode([]byte(str(obj(found.Get("value")).Get("text"))))
	if err != nil || len(arr(decoded)) != 2 || obj(arr(decoded)[0]).Get("path") != "_chat.md" || obj(arr(decoded)[1]).Get("path") != "-chat.md" {
		t.Fatal("search did not use logical order/limit", string(Encode(found)), err)
	}
	var text strings.Builder
	for offset := float64(0); ; {
		page := documentTool(t, owner, root, "chat_read_file", New("path", "a.md", "offset", offset, "max_chars", float64(1000)), New("context", New("maxResultBytes", float64(1300))))
		if page.Has("error") {
			t.Fatal(string(Encode(page)))
		}
		value := obj(page.Get("value"))
		text.WriteString(str(value.Get("text")))
		next := obj(value.Get("data")).Get("nextOffset")
		if next == nil {
			break
		}
		if num(next) <= offset {
			t.Fatal("page cursor did not advance")
		}
		offset = num(next)
	}
	raw, err := Raw(root, "a")
	if err != nil || text.String() != raw.Get("text") {
		t.Fatal("Unicode paging changed canonical bytes", err)
	}
}

func TestConversationFileToolKeepsTargetedArchivedEditsAndExplicitDamageRepair(t *testing.T) {
	root, _ := readStateFixture(t)
	owner := &Owner{}
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	chat.Set("note", "Keep this note")
	obj(chat.Get("metadata")).Set("archived_at", float64(123))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	read := documentTool(t, owner, root, "chat_read_file", New("path", "archived/chat.md", "message_id", float64(2)), nil)
	value := obj(read.Get("value"))
	if read.Has("error") || strings.Contains(str(value.Get("text")), "First answer") || obj(value.Get("data")).Get("path") != "archived/chat.md" {
		t.Fatal("targeted archived read changed", string(Encode(read)))
	}
	selected, err := Parse(str(value.Get("text")))
	if err != nil {
		t.Fatal(err)
	}
	obj(arr(selected.Get("messages"))[0]).Set("content", queueContent("Archived correction"))
	text, err := Serialize(selected)
	if err != nil {
		t.Fatal(err)
	}
	args := New("path", "archived/chat.md", "message_id", float64(2), "content", text, "expected_sha256", obj(value.Get("data")).Get("sha256"))
	stale := documentTool(t, owner, root, "chat_write_file", args.Copy().Merge(New("expected_sha256", "old")), nil)
	if !strings.Contains(str(stale.Get("error")), "changed") {
		t.Fatal("stale write accepted", string(Encode(stale)))
	}
	prepared := documentTool(t, owner, root, "chat_write_file", args, nil)
	published := documentTool(t, owner, root, "chat_write_file", nil, New("plan", prepared.Get("value")))
	if prepared.Has("error") || published.Has("error") {
		t.Fatal(string(Encode(prepared)), string(Encode(published)))
	}
	row, err = Read(root, "chat")
	chat = obj(row.Get("chat"))
	if err != nil || chat.Get("note") != "Keep this note" || len(arr(chat.Get("messages"))) != 2 || SearchableText(obj(obj(arr(chat.Get("messages"))[0]).Get("content")), true, "assistant") != "First answer" || SearchableText(obj(obj(arr(chat.Get("messages"))[1]).Get("content")), true, "assistant") != "Archived correction" {
		t.Fatal("targeted edit replaced unrelated content", string(Encode(row)), err)
	}
	for _, path := range []string{"../outside.md", "archived/../../outside.md", "other/chat.md"} {
		if reply := documentTool(t, owner, root, "chat_read_file", New("path", path), nil); !reply.Has("error") {
			t.Fatal("escaping path accepted", path)
		}
	}
	path, err := Path(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path, filepath.Join(root, "linked.md")); err != nil {
		t.Fatal(err)
	}
	if reply := documentTool(t, owner, root, "chat_read_file", New("path", "linked.md"), nil); !reply.Has("error") {
		t.Fatal("symlink read accepted")
	}
	if err := os.Remove(filepath.Join(root, "linked.md")); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	damaged := strings.Replace(string(original), `"id":1`, `"id":`, 1)
	if damaged == string(original) {
		t.Fatal("fixture did not damage the intended message")
	}
	if err := os.WriteFile(path, []byte(damaged), 0600); err != nil {
		t.Fatal(err)
	}
	read = documentTool(t, owner, root, "chat_read_file", New("path", "chat.md"), nil)
	value = obj(read.Get("value"))
	if read.Has("error") || !obj(value.Get("data")).Has("history_error") {
		t.Fatal("damaged source not available for explicit repair", string(Encode(read)))
	}
	good := documentTool(t, owner, root, "chat_read_file", New("path", "chat.md", "message_id", float64(2)), nil)
	if good.Has("error") || !strings.Contains(str(obj(good.Get("value")).Get("text")), "Archived correction") {
		t.Fatal("healthy message blocked by damaged neighbour", string(Encode(good)))
	}
	prepared = documentTool(t, owner, root, "chat_write_file", New("path", "chat.md", "content", string(original), "expected_sha256", obj(value.Get("data")).Get("sha256")), nil)
	published = documentTool(t, owner, root, "chat_write_file", nil, New("plan", prepared.Get("value")))
	changes := obj(obj(published.Get("value")).Get("changes"))
	if prepared.Has("error") || published.Has("error") || changes.Get("clearCaches") != true {
		t.Fatal("explicit repair lost cache invalidation", string(Encode(prepared)), string(Encode(published)))
	}
	if repaired, err := Read(root, "chat"); err != nil || len(arr(obj(repaired.Get("chat")).Get("messages"))) != 2 {
		t.Fatal("repair did not restore canonical messages", err)
	}
}

func TestReadChatMessagesKeepsProjectionSelectionAndStreamingPrivacy(t *testing.T) {
	root := t.TempDir()
	chat := testChat()
	parts := []any{New("type", "text", "text", "<think>Hidden reasoning</think>Visible answer"), New("type", "tool_call", "id", "c", "name", "read_file", "args", New("path", "hidden")), New("type", "tool_result", "id", "c", "name", "read_file", "result", "Hidden trace"), New("type", "image", "assetId", "picture", "filename", "photo.png", "mimeType", "image/png")}
	chat.Set("messages", []any{
		New("id", 1, "session_id", "chat", "role", "user", "created_at", 1, "state", "final", "content", queueContent("<think>Literal user example</think>")),
		New("id", 3, "session_id", "chat", "role", "assistant", "created_at", 3, "state", "final", "content", New("version", 2, "parts", parts)),
		New("id", 4, "session_id", "chat", "role", "assistant", "created_at", 4, "state", "streaming", "content", queueContent("Unfinished private state")),
	})
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	other := testChat()
	obj(other.Get("metadata")).Set("id", "other")
	obj(arr(other.Get("messages"))[0]).Merge(New("id", 2, "session_id", "other", "content", queueContent("Foreign message")))
	if _, err := Write(root, other, true, "", ""); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	ctx := New("context", New("sessionId", "chat"))
	read := documentTool(t, owner, root, "read_chat_messages", New("message_ids", []any{float64(3)}), ctx)
	value := obj(read.Get("value"))
	text := str(value.Get("text"))
	message := obj(arr(obj(value.Get("data")).Get("messages"))[0])
	if read.Has("error") || !strings.Contains(text, "Visible answer") || strings.Contains(text, "Hidden") || strings.Contains(text, "read_file") || message.Get("sessionId") != "chat" || message.Get("messageId") != float64(3) || message.Get("createdAt") != float64(0) || !j.DeepEqual(message.Get("attachments"), []any{New("type", "image", "assetId", "picture", "filename", "photo.png", "mimeType", "image/png")}) {
		t.Fatal("message projection lost privacy/provenance/attachments", string(Encode(read)))
	}
	archived := documentTool(t, owner, root, "read_chat_messages", New("message_ids", []any{float64(3)}), ctx.Copy().Merge(New("includeArchived", true)))
	if text := str(obj(archived.Get("value")).Get("text")); !strings.Contains(text, "Hidden reasoning") || !strings.Contains(text, "Hidden trace") {
		t.Fatal("explicit archived projection lost operations", text)
	}
	for _, args := range []*Object{New("from_id", float64(1), "to_id", float64(4)), New("message_ids", []any{float64(3)}, "before", float64(1), "after", float64(1))} {
		read := documentTool(t, owner, root, "read_chat_messages", args, ctx)
		value := obj(read.Get("value"))
		if read.Has("error") || !j.DeepEqual(obj(value.Get("data")).Get("messageIds"), []any{float64(1), float64(3)}) || !strings.Contains(str(value.Get("text")), "<think>Literal user example</think>") || strings.Contains(str(value.Get("text")), "Foreign message") || strings.Contains(str(value.Get("text")), "Unfinished") {
			t.Fatal("range/context exposed another session or streaming row", string(Encode(read)))
		}
	}
	for _, args := range []*Object{New(), New("message_ids", []any{float64(2)}), New("message_ids", []any{float64(4)}), New("message_ids", []any{float64(1)}, "before", float64(21))} {
		if reply := documentTool(t, owner, root, "read_chat_messages", args, ctx); !reply.Has("error") {
			t.Fatal("invalid selection accepted", string(Encode(args)))
		}
	}
	if reply := documentTool(t, owner, root, "read_chat_messages", New("message_ids", []any{float64(1)}), nil); !strings.Contains(str(reply.Get("error")), "active chat session") {
		t.Fatal("missing active session accepted", string(Encode(reply)))
	}
	selected := documentTool(t, owner, root, "read_chat_messages", New("session_id", "other", "message_ids", []any{float64(2)}), ctx)
	if selected.Has("error") || obj(obj(selected.Get("value")).Get("data")).Get("sessionId") != "other" || !strings.Contains(str(obj(selected.Get("value")).Get("text")), "Foreign message") {
		t.Fatal("explicit search-result session unavailable", string(Encode(selected)))
	}
	row, err := Read(root, "other")
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(row.Get("chat"))
	obj(chat.Get("metadata")).Ensure("meta").Set("privacy", New("private", true))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	args := New("session_id", "other", "message_ids", []any{float64(2)})
	if denied := documentTool(t, owner, root, "read_chat_messages", args, ctx); denied.Get("error") != "Session is locked" {
		t.Fatal("locked search-result session exposed", string(Encode(denied)))
	}
	access := New("op", "access", "sessionId", "other", "userId", "user-1", "executionHost", "retained-executor")
	begun := owner.Call(access.Copy().Merge(New("command", "begin", "change", "unlock")), nil)
	owner.Call(access.Copy().Merge(New("command", "finish", "slot", obj(begun.Get("value")).Get("slot"), "result", New("grant", true))), nil)
	replacement := &Owner{}
	replacement.Observe(owner.Checkpoint())
	if read := documentTool(t, replacement, root, "read_chat_messages", args, ctx); read.Has("error") {
		t.Fatal("retained executor grant lost on owner replacement", string(Encode(read)))
	}
	replacement.Call(access.Copy().Merge(New("command", "begin", "change", "lock")), nil)
	replacement.Observe(owner.Checkpoint())
	if denied := documentTool(t, replacement, root, "read_chat_messages", args, ctx.Copy().Merge(New("unlocked", []any{"other"}))); denied.Get("error") != "Session is locked" {
		t.Fatal("stale grant bypassed explicit revocation", string(Encode(denied)))
	}
}
