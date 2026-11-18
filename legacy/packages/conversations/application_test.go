package conversations

import (
	"fmt"
	"os"

	"strings"
	"testing"
)

func TestDamagedHeaderRetainsCachedPrivacyAndArchiveThroughOwnerReplacement(t *testing.T) {
	root := t.TempDir()
	owner := &Owner{}
	for index := 0; index < 12; index++ {
		id := fmt.Sprintf("chat-%02d", index)
		chat := obj(clone(testChat()))
		metadata := obj(chat.Get("metadata"))
		chat.Set("messages", []any{})
		metadata.Set("id", id)
		metadata.Set("name", "Preserved title "+id)
		if index == 0 {
			metadata.Set("archived_at", float64(1000))
			obj(metadata.Get("meta")).Set("privacy", New("private", true))
		}
		if _, err := Write(root, chat, true, "", ""); err != nil {
			t.Fatal(err)
		}
		reply := owner.Call(New("op", "read", "directory", root, "id", id), nil)
		if reply.Has("error") {
			t.Fatal(string(Encode(reply)))
		}
	}
	path, err := Path(root, "chat-00")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("damaged header"), 0600); err != nil {
		t.Fatal(err)
	}
	next := &Owner{}
	next.Observe(owner.Checkpoint())
	next.ObserveSummaries(owner.SummaryCheckpoint())
	reply := next.Call(New("op", "autonomy", "action", "application", "command", "list", "directory", root, "archived", true, "userId", "user-1", "unlocked", []any{}), nil)
	transition := obj(reply.Get("value"))
	if transition.Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	rows := arr(transition.Get("value"))
	if len(rows) != 1 {
		t.Fatal(string(Encode(rows)))
	}
	row := obj(rows[0])
	if row.Get("name") != autonomyHash("chat-00:Preserved title chat-00") || row.Get("private") != true || row.Get("archived_at") != float64(1000) || row.Get("latest_message") != nil || !strings.Contains(str(row.Get("history_error")), "needs repair") {
		t.Fatal(string(Encode(row)))
	}
	bytes, _ := os.ReadFile(path)
	if string(bytes) != "damaged header" {
		t.Fatal("cached header overwrote damaged source")
	}
	healthy := next.Call(New("op", "autonomy", "action", "application", "command", "list", "directory", root, "archived", false, "userId", "user-1", "unlocked", []any{}), nil)
	if len(arr(obj(healthy.Get("value")).Get("value"))) != 11 {
		t.Fatal("damaged record blocked healthy records", string(Encode(healthy)))
	}
}
