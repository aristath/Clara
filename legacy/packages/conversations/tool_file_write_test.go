package conversations

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func preparedFileToolFixture(t *testing.T) (string, *Owner, *Object) {
	t.Helper()
	root, _ := readStateFixture(t)
	owner := &Owner{}
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(clone(row.Get("chat")))
	obj(arr(chat.Get("messages"))[0]).Set("id", float64(1000))
	text, err := Serialize(chat)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := Raw(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	request := New("op", "autonomy", "action", "tool-messages", "command", "chat_write_file", "directory", root, "userId", "user-1", "args", New("path", "chat.md", "content", text, "expected_sha256", raw.Get("sha256")))
	transition := obj(owner.Call(request, nil).Get("value"))
	if transition.Get("error") != nil {
		t.Fatal(string(Encode(transition)))
	}
	return root, owner, obj(transition.Get("value"))
}

func TestPreparedFileEditRechecksCrossConversationIDsAtPublication(t *testing.T) {
	root, owner, plan := preparedFileToolFixture(t)
	row, err := Read(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	other := obj(clone(row.Get("chat")))
	obj(other.Get("metadata")).Set("id", "other")
	obj(other.Get("metadata")).Del("revision")
	for index, value := range arr(other.Get("messages")) {
		obj(value).Set("session_id", "other")
		obj(value).Set("id", float64(1000+index))
	}
	changed := owner.Call(New("op", "write", "directory", root, "chat", other, "create", true), nil)
	if changed.Get("error") != nil {
		t.Fatal(string(Encode(changed)))
	}
	before, err := Raw(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	request := New("op", "autonomy", "action", "tool-messages", "command", "chat_write_file", "directory", root, "userId", "user-1", "plan", plan)
	reply := obj(owner.Call(request, nil).Get("value"))
	if reply.Get("error") != "Message IDs must be unique across conversations" {
		t.Fatal(string(Encode(reply)))
	}
	after, err := Raw(root, "chat")
	if err != nil || !j.DeepEqual(before, after) {
		t.Fatal("collision overwrote original file", err)
	}
	if _, err := os.Stat(filepath.Join(root, ".message-sequence")); !os.IsNotExist(err) {
		t.Fatal("rejected edit consumed allocator state", err)
	}
}

func TestPreparedFileEditRecognizesPublishedBytesAcrossOwnerReplacement(t *testing.T) {
	root, owner, plan := preparedFileToolFixture(t)
	checkpoint := owner.Checkpoint()
	request := New("op", "autonomy", "action", "tool-messages", "command", "chat_write_file", "directory", root, "userId", "user-1", "plan", plan)
	published := obj(owner.Call(request, nil).Get("value"))
	if published.Get("error") != nil {
		t.Fatal(string(Encode(published)))
	}
	before, err := Raw(root, "chat")
	if err != nil {
		t.Fatal(err)
	}
	owner = &Owner{}
	request.Set("recovering", true)
	recovered := obj(owner.Call(request, checkpoint).Get("value"))
	if recovered.Get("error") != nil || !j.DeepEqual(recovered.Get("value"), published.Get("value")) {
		t.Fatal(string(Encode(recovered)))
	}
	after, err := Raw(root, "chat")
	if err != nil || !j.DeepEqual(before, after) {
		t.Fatal("lost receipt caused another file revision", err)
	}
}
