package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArchiveMovesPreserveCanonicalStateAndRepairTheOriginalFile(t *testing.T) {
	root := t.TempDir()
	chat := testChat()
	chat.Set("note", "Retained note")
	chat.Set("state", New("read", New("version", 1, "throughId", 1, "pending", New())))
	obj(obj(chat.Get("metadata")).Get("meta")).Merge(New("privacy", New("private", true), "brain", "main"))
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	original, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	before := obj(original.Get("chat"))
	for _, archived := range []any{float64(123), nil} {
		row, err := Read(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		current := obj(row.Get("chat"))
		obj(current.Get("metadata")).Set("archived_at", archived)
		if _, err := Write(root, current, false, "", str(row.Get("fingerprint"))); err != nil {
			t.Fatal(err)
		}
		want := filepath.Join(root, "chat.md")
		if archived != nil {
			want = filepath.Join(root, "archived/chat.md")
		}
		path, err := Path(root, "chat")
		if err != nil || path != want {
			t.Fatal("wrong archive location", path, err)
		}
		stored, err := Read(root, "chat")
		if err != nil {
			t.Fatal(err)
		}
		saved := obj(stored.Get("chat"))
		for _, field := range []string{"messages", "note", "state"} {
			if !j.DeepEqual(saved.Get(field), before.Get(field)) {
				t.Fatal("archive changed canonical field", field, string(Encode(saved)))
			}
		}
		if !j.DeepEqual(obj(saved.Get("metadata")).Get("meta"), obj(before.Get("metadata")).Get("meta")) {
			t.Fatal("archive lost private metadata")
		}
		if _, err := Write(root, obj(original.Get("chat")), false, "", str(original.Get("fingerprint"))); err == nil {
			t.Fatal("stale pre-move document overwrote archive")
		}
	}
	path, err := Path(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	raw = []byte(strings.Replace(string(raw), `"archived_at":null`, `"archived_at":"1970-01-01T00:00:00.123Z"`, 1))
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	if err := Place(root, obj(obj(row.Get("chat")).Get("metadata"))); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "archived/chat.md")
	moved, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	bytes, err := os.ReadFile(target)
	if err != nil || !os.SameFile(info, moved) || string(raw) != string(bytes) {
		t.Fatal("interrupted move copied/rewrote original", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("old archive source survived", err)
	}
}

func TestCanonicalConversationDiscoveryRejectsAliasesDuplicatesAndMismatchedNames(t *testing.T) {
	for _, folder := range []string{"archived", "workers"} {
		root := chatRunTestRoot(t)
		path := filepath.Join(root, "chat.md")
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(filepath.Join(root, folder), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, folder, "chat.md"), raw, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Read(root, "chat"); err == nil || !strings.Contains(err.Error(), "Duplicate conversation") {
			t.Fatal("ambiguous canonical identity accepted", folder, err)
		}
		if _, err := Files(root); err == nil || !strings.Contains(err.Error(), "Duplicate conversation") {
			t.Fatal("discovery hid duplicate identity", folder, err)
		}
		after, err := os.ReadFile(path)
		if err != nil || string(after) != string(raw) {
			t.Fatal("discovery changed either source", err)
		}
		other := chatRunTestRoot(t)
		if err := os.Symlink(root, filepath.Join(other, folder)); err != nil {
			t.Fatal(err)
		}
		if _, err := Read(other, "chat"); err == nil {
			t.Fatal("symlinked managed folder accepted", folder)
		}
	}
	root := chatRunTestRoot(t)
	bytes, err := os.ReadFile(filepath.Join(root, "chat.md"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "wrong.md"), bytes, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(root, "wrong"); err == nil || !strings.Contains(err.Error(), "filename") {
		t.Fatal("mismatched file identity accepted", err)
	}
	link := filepath.Join(t.TempDir(), "linked")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if _, err := scanFiles(link); err == nil {
		t.Fatal("symlinked conversation root accepted")
	}
}

func TestCanonicalAllocatorRetainsImportedHighWatermarkAndAppendReceiptAcrossReopen(t *testing.T) {
	root := t.TempDir()
	chat := testChat()
	obj(arr(chat.Get("messages"))[0]).Set("id", float64(9000))
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	other := testChat()
	obj(other.Get("metadata")).Set("id", "other")
	other.Set("messages", []any{})
	if _, err := Write(root, other, true, "", ""); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	call := func(command, session, request, text string) *Object {
		t.Helper()
		reply := owner.Call(New("op", "autonomy", "action", "mutation", "command", command, "directory", root, "userId", "user-1", "sessionId", session, "role", "user", "requestId", request, "content", text, "now", 10000), nil)
		return obj(reply.Get("value"))
	}
	first := call("append", "chat", "once", "New message")
	if first.Has("error") || obj(obj(first.Get("value")).Get("value")).Get("id") != float64(9001) {
		t.Fatal("import high watermark lost", string(Encode(first)))
	}
	owner = &Owner{}
	replay := call("append", "chat", "once", "New message")
	if replay.Has("error") || obj(obj(replay.Get("value")).Get("value")).Get("id") != float64(9001) {
		t.Fatal("reopen changed append receipt", string(Encode(replay)))
	}
	if reply := call("append", "chat", "once", "Different"); !reply.Has("error") {
		t.Fatal("receipt accepted different text", reply)
	}
	next := call("append", "other", "next", "Next message")
	if next.Has("error") || obj(obj(next.Get("value")).Get("value")).Get("id") != float64(9002) {
		t.Fatal("cross-conversation sequence changed", string(Encode(next)))
	}
}

func TestStreamingPublicationSurvivesArchiveAndSteeringWithoutAParallelFile(t *testing.T) {
	root := chatRunTestRoot(t)
	c := autonomyClient{t: t}
	frame := chatRunTestFrame(t, &c, root)
	frame.Merge(New("command", "flush", "events", []any{New("type", "text", "text", "Durable streamed words")}))
	flushed := obj(c.ok("chatRun", frame))
	c.ok("mutation", mutationFrame(t, root, "append").Merge(New("role", "user", "content", "A correction", "requestId", "steer")))
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(row.Get("chat"))
	chat.Set("note", "Independent note")
	obj(chat.Get("metadata")).Set("archived_at", float64(123))
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	frame.Merge(New("command", "finish", "status", "done", "contentHash", flushed.Get("contentHash")))
	c.ok("chatRun", frame)
	row, err = Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(row.Get("chat"))
	messages := arr(chat.Get("messages"))
	if len(messages) != 3 || obj(messages[1]).Get("state") != "final" || obj(messages[2]).Get("role") != "user" || chat.Get("note") != "Independent note" || !strings.Contains(string(Encode(obj(messages[1]).Get("content"))), "Durable streamed words") {
		t.Fatal("archive or steering lost streamed content, chronology or independent state", string(Encode(chat)))
	}
	path, err := Path(root, "chat")
	if err != nil || path != filepath.Join(root, "archived/chat.md") {
		t.Fatal(path, err)
	}
	for _, absent := range []string{"chat.md", ".live", ".compact"} {
		if _, err := os.Stat(filepath.Join(root, absent)); !os.IsNotExist(err) {
			t.Fatal("parallel or stale history", absent, err)
		}
	}
}
