package domains

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCreateChatMatchesCapturedTSCallbacksAndCanonicalRecords(t *testing.T) {
	data, err := os.ReadFile("testdata/conversation-create-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range values(objectValue(decoded).Get("cases")) {
		capture := objectValue(value)
		t.Run(stringValue(capture.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			directory := filepath.Join(root, "users", stringValue(capture.Get("recipient")), "chats")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			for _, name := range objectValue(capture.Get("before")).Keys() {
				if err := os.WriteFile(filepath.Join(directory, name), []byte(stringValue(objectValue(capture.Get("before")).Get(name))), 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				if action == "domainObservations" {
					return nil, nil // Global native guards are not a recipient callback.
				}
				if user != capture.Get("recipient") {
					return nil, fmt.Errorf("Wrong recipient %s", user)
				}
				switch action {
				case "conversationContext":
					t.Error("Native chat creation required a Node directory callback")
					return nil, fmt.Errorf("Node is unavailable")
				case "domainObservations", "conversationChanges":
					return nil, nil
				}
				return nil, fmt.Errorf("Unexpected callback %s", action)
			})
			t.Cleanup(h.Close)
			request := j.New("domain", "conversation-tool", "op", "create_chat", "args", capture.Get("args"), "context", capture.Get("context"), "user", capture.Get("user"), "callId", "captured-create", "public", true, "notify", capture.Get("notify"))
			reply := finishDomain(h, request)
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			if strings.HasPrefix(stringValue(capture.Get("label")), "retry") {
				if capture.Get("label") == "retry-other-args" {
					request.Set("args", j.New("title", "Other title", "message", "Other content"))
				}
				replayed := finishDomain(h, request)
				if !j.DeepEqual(replayed.Get("result"), reply.Get("result")) {
					t.Fatal(string(j.Encode(replayed)))
				}
			}
			listing := h.conversations.Call(j.New("op", "files", "directory", directory), nil)
			if listing.Get("error") != nil {
				t.Fatal(string(j.Encode(listing)))
			}
			chats := []any{}
			for _, value := range values(listing.Get("value")) {
				row := h.conversations.Call(j.New("op", "read", "directory", directory, "id", objectValue(value).Get("id")), nil)
				if row.Get("error") != nil {
					t.Fatal(string(j.Encode(row)))
				}
				chat := objectValue(objectValue(row.Get("value")).Get("chat"))
				metadata := objectValue(chat.Get("metadata"))
				metadata.Set("created_at", float64(1000))
				metadata.Set("updated_at", float64(1000))
				for _, value := range values(chat.Get("messages")) {
					message := objectValue(value)
					message.Set("created_at", float64(1000))
					if message.Get("finalized_at") != nil {
						message.Set("finalized_at", float64(1000))
					}
				}
				chats = append(chats, chat)
			}
			actual.Set("chats", chats)
			sequence := h.conversations.Call(j.New("op", "next-id", "directory", directory), nil)
			if sequence.Get("error") != nil {
				t.Fatal(string(j.Encode(sequence)))
			}
			actual.Set("nextId", sequence.Get("value"))
			if !j.DeepEqual(actual, capture.Get("predecessor")) {
				t.Fatalf("native %s != actual TS %s", j.Encode(actual), j.Encode(capture.Get("predecessor")))
			}
		})
	}
}

func TestConversationWritesMatchCapturedTSCallbacksAndCanonicalFiles(t *testing.T) {
	data, err := os.ReadFile("testdata/conversation-write-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	documents := objectValue(fixture.Get("documents"))
	app, _ := filepath.Abs("../../..")
	for _, value := range values(fixture.Get("cases")) {
		capture := objectValue(value)
		t.Run(stringValue(capture.Get("label")), func(t *testing.T) {
			directory := t.TempDir()
			for _, folder := range []string{"archived", "workers"} {
				if err := os.Mkdir(filepath.Join(directory, folder), 0700); err != nil {
					t.Fatal(err)
				}
			}
			for _, name := range objectValue(capture.Get("files")).Keys() {
				path := filepath.Join(directory, name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				key := stringValue(objectValue(capture.Get("files")).Get(name))
				if err := os.WriteFile(path, []byte(stringValue(documents.Get(key))), 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				switch action {
				case "domainObservations", "conversationChanges":
					return nil, nil
				}
				return nil, fmt.Errorf("Unexpected external callback %s", action)
			})
			t.Cleanup(h.Close)
			request := j.New("domain", "conversation-tool", "op", capture.Get("name"), "args", capture.Get("args"), "context", capture.Get("context"), "directory", directory, "user", "user-1", "callId", "captured-write", "public", true, "notify", true)
			reply := finishDomain(h, request)
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			expected := objectValue(capture.Get("predecessor")).Copy()
			if expected.Has("nextId") {
				allocated := h.conversations.Call(j.New("op", "next-id", "directory", directory), nil)
				if allocated.Get("error") != nil {
					t.Fatal(string(j.Encode(allocated)))
				}
				actual.Set("nextId", allocated.Get("value"))
			}
			files := j.New()
			if err := filepath.WalkDir(directory, func(path string, entry fs.DirEntry, problem error) error {
				if problem != nil {
					return problem
				}
				if entry.IsDir() {
					return nil
				}
				data, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				relative, err := filepath.Rel(directory, path)
				if err != nil {
					return err
				}
				files.Set(relative, string(data))
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			actual.Set("files", files)
			expectedFiles := j.New()
			for _, name := range objectValue(expected.Get("files")).Keys() {
				expectedFiles.Set(name, documents.Get(stringValue(objectValue(expected.Get("files")).Get(name))))
			}
			expected.Set("files", expectedFiles)
			if !j.DeepEqual(actual, expected) {
				t.Fatalf("native %s != actual TS %s", j.Encode(actual), j.Encode(expected))
			}
		})
	}
}

func TestAcceptedNoteResultSurvivesStringRepairAndOwnerLossWithoutRestoringOldContent(t *testing.T) {
	data, err := os.ReadFile("testdata/conversation-write-predecessor.json")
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
	stringsPath := filepath.Join(app, "data/llm-strings.json")
	if err := os.WriteFile(stringsPath, j.Encode(j.New("strings", j.New())), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	request := j.New("domain", "conversation-tool", "op", "conversation_memory_write", "directory", directory, "callId", "retained-note", "args", j.New("content", "Original accepted note"), "context", j.New("sessionId", "chat"))
	prepared := objectValue(h.privateCall(request).Get("next"))
	accepted := objectValue(h.privateCall(prepared).Get("next"))
	if accepted == nil || accepted.Get("saved") != true || accepted.Has("args") {
		t.Fatal("accepted intent was lost or duplicated", string(j.Encode(accepted)))
	}
	failed := h.privateCall(accepted)
	next := objectValue(failed.Get("next"))
	if failed.Get("error") == nil || next == nil || next.Get("saved") != true {
		t.Fatal(string(j.Encode(failed)))
	}
	changed := h.conversations.Call(j.New("op", "autonomy", "action", "working-memory", "command", "write", "directory", directory, "sessionId", "chat", "content", "A newer accepted note"), nil)
	if objectValue(changed.Get("value")).Get("error") != nil {
		t.Fatal(string(j.Encode(changed)))
	}
	before, err := os.ReadFile(filepath.Join(directory, "chat.md"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stringsPath, j.Encode(j.New("strings", j.New("tool_results.working_memory.saved", "Retained note saved."))), 0600); err != nil {
		t.Fatal(err)
	}
	h2 := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h2.Close)
	recovered := finishDomain(h2, next)
	if recovered.Get("error") != nil || objectValue(recovered.Get("result")).Get("text") != "Retained note saved." {
		t.Fatal(string(j.Encode(recovered)))
	}
	after, err := os.ReadFile(filepath.Join(directory, "chat.md"))
	if err != nil || string(before) != string(after) {
		t.Fatal("render repair restored an obsolete note", err)
	}
}
