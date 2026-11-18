package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"testing"
)

func TestReaderKeepsSnapshotReplayPagingSelectedSourceAndPrivacy(t *testing.T) {
	root := t.TempDir()
	chat := testChat()
	original := strings.Repeat("A feeling with its exact words. 😀 ", 200)
	obj(arr(chat.Get("messages"))[0]).Set("content", queueContent(original))
	chat.Set("messages", append(arr(chat.Get("messages")), New("id", 2, "session_id", "chat", "role", "user", "state", "final", "created_at", 2000, "content", queueContent("Second original"))))
	if _, err := Write(root, chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	call := func(command string, args *Object, invocation string) *Object {
		t.Helper()
		return documentTool(t, owner, root, command, args, New("context", New("sessionId", "chat", "invocationId", invocation, "maxResultBytes", float64(2600))))
	}
	read := func(args *Object, invocation string) *Object {
		t.Helper()
		reply := call("next_chat_message", args, invocation)
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
		return obj(reply.Get("value"))
	}
	first := read(New("restart", true), "first")
	if !j.DeepEqual(first, read(New("restart", true), "first")) {
		t.Fatal("lost page reply advanced bookmark")
	}
	assembled := ""
	for page, result := 0, first; ; page++ {
		if obj(result.Get("data")).Get("message_id") != float64(1) {
			t.Fatal("reader advanced before the complete original", string(Encode(result)))
		}
		text := str(result.Get("text"))
		_, body, ok := strings.Cut(text, "\n")
		if !ok {
			t.Fatal(text)
		}
		assembled += body
		if obj(result.Get("data")).Get("continued") != true {
			break
		}
		if page > 30 {
			t.Fatal("reader did not finish bounded original")
		}
		owner = &Owner{}
		result = read(New(), fmt.Sprint("page-", page))
	}
	if assembled != original {
		t.Fatal("paged original words changed")
	}
	// Append audit activity after snapshot selection. It must not become a new source.
	document, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	current := obj(document.Get("chat"))
	current.Set("messages", append(arr(current.Get("messages")), New("id", 3, "session_id", "chat", "role", "assistant", "state", "final", "created_at", 3000, "content", queueContent("Checking the first message")), New("id", 4, "session_id", "chat", "role", "user", "state", "final", "created_at", 4000, "content", queueContent("Proceed"))))
	if _, err := Write(root, current, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if obj(read(New(), "second").Get("data")).Get("message_id") != float64(2) || obj(read(New(), "end").Get("data")).Get("done") != true || obj(read(New(), "end").Get("data")).Get("done") != true {
		t.Fatal("reader chased appended activity or lost terminal replay")
	}
	if source := call("reader-source", New(), "source"); source.Has("error") || source.Get("value") != nil {
		t.Fatal("finished reader retained a capture source", string(Encode(source)))
	}
	// A selected conversation remains selected without repeating its ID.
	other := testChat()
	obj(other.Get("metadata")).Set("id", "other")
	obj(arr(other.Get("messages"))[0]).Merge(New("session_id", "other", "content", queueContent("My old dog was my partner.")))
	if _, err := Write(root, other, true, "", ""); err != nil {
		t.Fatal(err)
	}
	selected := read(New("session_id", "other"), "selected")
	if !strings.Contains(str(selected.Get("text")), "my partner") || !j.DeepEqual(obj(call("reader-source", New(), "capture").Get("value")), New("session_id", "other", "message_id", float64(1))) {
		t.Fatal("selected source identity lost", string(Encode(selected)))
	}
	document, err = Read(root, "other")
	if err != nil {
		t.Fatal(err)
	}
	current = obj(document.Get("chat"))
	obj(arr(current.Get("messages"))[0]).Set("content", queueContent("Changed original"))
	if _, err := Write(root, current, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	if reply := call("reader-source", New(), "changed"); !strings.Contains(str(reply.Get("error")), "selected original changed") {
		t.Fatal("changed original accepted for memory evidence", string(Encode(reply)))
	}
	if !strings.Contains(str(read(New("restart", true), "restart").Get("text")), "Changed original") {
		t.Fatal("restart ignored selected source")
	}
	document, err = Read(root, "other")
	if err != nil {
		t.Fatal(err)
	}
	current = obj(document.Get("chat"))
	obj(obj(current.Get("metadata")).Get("meta")).Set("privacy", New("private", true))
	if _, err := Write(root, current, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"next_chat_message", "reader-source"} {
		if reply := call(command, New(), "locked"); !strings.Contains(str(reply.Get("error")), "locked") {
			t.Fatal("locked source remained available", command, string(Encode(reply)))
		}
	}
}
