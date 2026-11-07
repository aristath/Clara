package domains

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeInspectorMatchesCapturedTypeScriptLiveAndStoredViews(t *testing.T) {
	data, err := os.ReadFile("../../conversations/testdata/inspector-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	for index, value := range values(fixture.Get("cases")) {
		row := objectValue(value)
		command := stringValue(row.Get("name"))
		if command != "sessions" && command != "detail" {
			continue
		}
		t.Run(fmt.Sprintf("%d-%s", index, command), func(t *testing.T) {
			root := t.TempDir()
			files := objectValue(objectValue(fixture.Get("states")).Get(stringValue(row.Get("state"))))
			for _, name := range files.Keys() {
				path := filepath.Join(root, "users", filepath.FromSlash(name))
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				body, err := base64.StdEncoding.DecodeString(stringValue(files.Get(name)))
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, body, 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(root, "", "user-1", nil)
			defer h.Close()
			grants := objectValue(row.Get("unlocked"))
			for _, user := range grants.Keys() {
				for _, id := range values(grants.Get(user)) {
					start, err := h.conversationAccess(user, j.New("command", "begin", "change", "unlock", "sessionId", id))
					if err != nil {
						t.Fatal(err)
					}
					if _, err := h.conversationAccess(user, j.New("command", "finish", "sessionId", id, "slot", objectValue(start).Get("slot"), "result", j.New("grant", true))); err != nil {
						t.Fatal(err)
					}
				}
			}
			for _, value := range objectValue(row.Get("live")).Values() {
				h.liveRuns.Restore(objectValue(j.Clone(value)).Merge(j.New("version", 1, "registration", 1)))
			}
			for _, value := range values(row.Get("activity")) {
				h.activity.history = append(h.activity.history, objectValue(j.Clone(value)))
			}
			args := values(row.Get("args"))
			id := ""
			if len(args) > 0 {
				id = stringValue(args[0])
			}
			q := j.New("command", command, "id", id, "directory", filepath.Join(root, "users", "clara", "chats"), "sourceDirectory", filepath.Join(root, "users", "user-1", "chats"), "scheduleDirectory", filepath.Join(root, "users", "clara"))
			before, err := capturedFiles(root)
			if err != nil {
				t.Fatal(err)
			}
			reply := h.liveInspection("user-1", j.New("query", q, "snapshot", objectValue(row.Get("contexts")).Get(id)))
			result := objectValue(reply.Get("result"))
			if expected := objectValue(row.Get("error")); expected != nil {
				if result.Get("error") != expected.Get("message") || result.Get("status") != expected.Get("status") {
					t.Fatalf("error differs from captured predecessor: %s", j.Encode(reply))
				}
			} else if string(j.Encode(reply.Get("result"))) != string(j.Encode(row.Get("value"))) {
				t.Fatalf("native inspection differs from captured predecessor\nwant %s\n got %s", j.Encode(row.Get("value")), j.Encode(reply))
			}
			after, err := capturedFiles(root)
			if err != nil || !j.DeepEqual(after, before) {
				t.Fatal("inspection changed canonical files", err)
			}
		})
	}
}
