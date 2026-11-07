package domains

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestConversationToolsMatchCapturedTSReadCallbacks(t *testing.T) {
	data, err := os.ReadFile("testdata/conversation-read-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	app, _ := filepath.Abs("../../..")
	for _, value := range values(fixture.Get("cases")) {
		capture := objectValue(value)
		t.Run(stringValue(capture.Get("name"))+"-"+string(j.Encode(capture.Get("args"))), func(t *testing.T) {
			directory := t.TempDir()
			for _, name := range objectValue(capture.Get("files")).Keys() {
				path := filepath.Join(directory, name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				key := stringValue(objectValue(capture.Get("files")).Get(name))
				if err := os.WriteFile(path, []byte(stringValue(objectValue(fixture.Get("documents")).Get(key))), 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(t.TempDir(), app, stringValue(capture.Get("user")), nil)
			t.Cleanup(h.Close)
			request := j.New("domain", "conversation-tool", "op", capture.Get("name"), "args", capture.Get("args"), "context", capture.Get("context"), "directory", directory, "user", capture.Get("user"), "executionTimeZone", capture.Get("executionTimeZone"))
			reply := h.privateCall(request)
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			if !j.DeepEqual(actual, capture.Get("predecessor")) {
				t.Fatalf("native %s != captured TS %s", j.Encode(actual), j.Encode(capture.Get("predecessor")))
			}
		})
	}
}

func TestConversationFileToolRendersEditableArgumentDiagnosticsAfterTargetChecks(t *testing.T) {
	data, err := os.ReadFile("testdata/conversation-read-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	first := objectValue(values(fixture.Get("cases"))[0])
	key := stringValue(objectValue(first.Get("files")).Get("chat.md"))
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "chat.md"), []byte(stringValue(objectValue(fixture.Get("documents")).Get(key))), 0600); err != nil {
		t.Fatal(err)
	}
	app := t.TempDir()
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/llm-strings.json"), j.Encode(j.New("strings", j.New("tool_errors.finite_number_required", "Repair {{field}} before continuing."))), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, stringValue(first.Get("user")), nil)
	t.Cleanup(h.Close)
	call := func(path string) *j.Object {
		return h.privateCall(j.New("domain", "conversation-tool", "op", "chat_read_file", "directory", directory, "args", j.New("path", path, "offset", "invalid")))
	}
	if reply := call("missing.md"); reply.Get("error") != "Conversation not found" {
		t.Fatal("argument rendering changed target validation order", string(j.Encode(reply)))
	}
	if reply := call("chat.md"); reply.Get("error") != "Repair offset before continuing." {
		t.Fatal("native argument diagnostics ignored editable strings", string(j.Encode(reply)))
	}
}
