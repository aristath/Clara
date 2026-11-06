package conversations

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestApplicationPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := obj(decoded)
	root := t.TempDir()
	for _, value := range arr(fixture.Get("chats")) {
		chat := obj(value)
		if err := os.WriteFile(filepath.Join(root, str(chat.Get("id"))+".md"), []byte(str(chat.Get("text"))), 0600); err != nil {
			t.Fatal(err)
		}
	}
	owner := &Owner{}
	for index, value := range arr(fixture.Get("cases")) {
		test := obj(value)
		q := obj(clone(test.Get("request")))
		t.Run(str(q.Get("command"))+"-"+str(q.Get("sessionId")), func(t *testing.T) {
			q.Merge(New("op", "autonomy", "action", "application", "directory", root, "userId", "user-1", "unlocked", []any{}))
			reply := owner.Call(q, nil)
			transition := obj(reply.Get("value"))
			if reply.Has("error") || transition.Has("error") {
				t.Fatalf("case %d: %s", index, Encode(reply))
			}
			if !j.DeepEqual(transition.Get("value"), test.Get("expected")) {
				t.Fatalf("case %d\nactual: %s\nexpected: %s", index, Encode(transition.Get("value")), Encode(test.Get("expected")))
			}
		})
	}
}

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
