package conversations

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func createToolRequest(root string) *Object {
	return New("op", "autonomy", "action", "tool-messages", "command", "create_chat", "directory", root, "userId", "user-1", "sessionId", "created", "title", "Opening", "message", "An assistant-first invitation", "now", 1000)
}

func TestPreparedChatCreationSurvivesOwnerReplacementWithoutOverwritingNewerHistory(t *testing.T) {
	root := t.TempDir()
	owner := &Owner{}
	request := createToolRequest(root)
	plan := obj(obj(owner.Call(request, nil).Get("value")).Get("value"))
	if plan == nil || plan.Get("chat") == nil {
		t.Fatal("missing native plan")
	}
	preparedCheckpoint := owner.Checkpoint()
	request.Set("plan", plan)
	accepted := obj(owner.Call(request, nil).Get("value"))
	if accepted.Get("error") != nil {
		t.Fatal(string(Encode(accepted)))
	}
	row, err := Read(root, "created")
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(clone(row.Get("chat")))
	obj(chat.Get("metadata")).Set("name", "A newer accepted title")
	if _, err := Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	before, err := Raw(root, "created")
	if err != nil {
		t.Fatal(err)
	}
	owner = &Owner{}
	request.Set("recovering", true)
	recovered := obj(owner.Call(request, preparedCheckpoint).Get("value"))
	if recovered.Get("error") != nil || !j.DeepEqual(recovered.Get("value"), accepted.Get("value")) {
		t.Fatal(string(Encode(recovered)))
	}
	after, err := Raw(root, "created")
	if err != nil || !j.DeepEqual(before, after) {
		t.Fatal("replay overwrote newer history", err)
	}
}

func TestPreparedChatCreationCannotResurrectADeletedConversation(t *testing.T) {
	root := t.TempDir()
	owner := &Owner{}
	request := createToolRequest(root)
	plan := obj(obj(owner.Call(request, nil).Get("value")).Get("value"))
	request.Set("plan", plan)
	if result := obj(owner.Call(request, nil).Get("value")); result.Get("error") != nil {
		t.Fatal(string(Encode(result)))
	}
	deleted := owner.Call(New("op", "autonomy", "action", "mutation", "directory", root, "sessionId", "created", "command", "delete", "now", 2000), nil)
	if object := obj(deleted.Get("value")); object.Get("error") != nil {
		t.Fatal(string(Encode(deleted)))
	}
	checkpoint := owner.Checkpoint()
	owner = &Owner{}
	request.Set("recovering", true)
	replayed := obj(owner.Call(request, checkpoint).Get("value"))
	if replayed.Get("error") != "Conversation was deleted" {
		t.Fatal(string(Encode(replayed)))
	}
	if _, err := os.Stat(filepath.Join(root, "created.md")); !os.IsNotExist(err) {
		t.Fatal("deleted conversation was recreated", err)
	}
}
