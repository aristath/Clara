package conversations

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"

	j "github.com/aristath/go-storage/jsonvalue"
)

// These two captures require a paused batch clock. Vitest cannot pause the Go
// owner's clock while making IPC calls, so compare them beside the actual owner.
func TestLiveRunsSplitMatchesPausedClockTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/chat-run-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != "58f9466e6647c0b5f9b7df7793926c63b6a68d94dff953211dd78202db221831" {
		t.Fatal("original TypeScript lifecycle capture changed")
	}
	decoded, err := Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	checked := []string{}
	for _, raw := range arr(decoded) {
		fixture := obj(raw)
		name := str(fixture.Get("name"))
		if name != "split-0" && name != "split-12" {
			continue
		}
		checked = append(checked, name)
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				steps := arr(fixture.Get("steps"))
				root := t.TempDir()
				directory := filepath.Join(root, "chats")
				initial := New("metadata", clone(obj(obj(steps[0]).Get("canonical")).Get("metadata")), "messages", []any{})
				obj(initial.Get("metadata")).Del("revision")
				if _, err := Write(directory, initial, true, "", ""); err != nil {
					t.Fatal(err)
				}
				h := NewLiveRuns(&Owner{}, LiveRunEffects{})
				defer h.Detach()
				user := "run-fixture-" + name
				call := func(command string, fields ...any) any {
					reply := h.Call(context.Background(), New("command", command, "userId", user, "id", "run").Merge(New(fields...)))
					if reply.Has("error") {
						t.Fatalf("%s: %s", command, Encode(reply))
					}
					return reply.Get("value")
				}
				call("create", "directory", directory, "sessionId", "chat", "now", 1700000000000)
				cursor := 0
				events, completion := []any{}, []any{}
				check := func(index int, result any) {
					t.Helper()
					old := obj(steps[index])
					state := liveSnapshot(t, h, user, "run")
					row, err := Read(directory, "chat")
					if err != nil {
						t.Fatal(err)
					}
					chat := obj(row.Get("chat"))
					for cursor < len(arr(state.Get("streamEvents"))) {
						event, finished, err := h.NextEvent(user, "run", cursor-1)
						if err != nil || finished || event == nil {
							t.Fatalf("missing event %d: %v", cursor, err)
						}
						events = append(events, New("event", event, "index", cursor, "live", clone(chat.Get("messages")), "canonical", clone(chat)))
						cursor++
					}
					if state.Get("status") == "done" {
						event, finished, err := h.NextEvent(user, "run", cursor-1)
						if err != nil || !finished || event != nil {
							t.Fatalf("missing terminal notification: %v", err)
						}
						events = append(events, New("event", nil, "live", clone(chat.Get("messages")), "canonical", clone(chat)))
						completion = append(completion, New("id", "run", "status", "done", "content", state.Get("assistantContent")))
					}
					run := New()
					for _, key := range obj(old.Get("run")).Keys() {
						run.Set(key, state.Get(key))
					}
					files := New()
					if err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
						if err != nil || path == root {
							return err
						}
						info, err := entry.Info()
						if err != nil {
							return err
						}
						file := New("mode", int(info.Mode().Perm()))
						if entry.IsDir() {
							file.Set("directory", true)
						} else {
							bytes, err := os.ReadFile(path)
							if err != nil {
								return err
							}
							file.Set("text", string(bytes))
						}
						relative, err := filepath.Rel(root, path)
						files.Set(relative, file)
						return err
					}); err != nil {
						t.Fatal(err)
					}
					actual := New("label", old.Get("label"), "result", New("value", result), "run", run,
						"record", obj(obj(chat.Get("state")).Get("runs")).Get("run"), "events", clone(events),
						"completion", clone(completion), "live", clone(chat), "canonical", clone(chat), "files", files)
					expected := obj(clone(old))
					normalizeSplitCapture(t, expected, true)
					normalizeSplitCapture(t, actual, false)
					if !j.DeepEqual(actual, expected) {
						t.Fatalf("%s differs\nactual: %s\noriginal: %s", old.Get("label"), Encode(actual), Encode(expected))
					}
				}
				check(0, nil)
				text := ""
				if name == "split-12" {
					text = "Before steer"
				}
				call("text", "text", text)
				content := New("version", 1, "parts", []any{New("type", "text", "text", "New direction")})
				appended, err := h.ownerQuery(New("op", "autonomy", "action", "mutation", "command", "append", "directory", directory,
					"sessionId", "chat", "userId", user, "role", "user", "content", content, "requestId", "mutation:fixture", "now", 1700000001000))
				if err != nil {
					t.Fatal(err)
				}
				incoming := obj(appended.Get("value"))
				call("enqueue", "message", New("messageId", incoming.Get("id"), "createdAt", incoming.Get("created_at"), "content", incoming.Get("content")))
				drained := arr(call("drain"))
				if len(drained) != 1 || !j.DeepEqual(obj(drained[0]).Get("content"), content) || num(obj(drained[0]).Get("messageId")) != 3 {
					t.Fatalf("steering changed: %s", Encode(drained))
				}
				check(1, call("split", "now", 1700000001000))
				call("text", "text", "After steer")
				call("finish", "status", "done", "now", 1700000001000)
				check(2, nil)
			})
		})
	}
	if len(checked) != 2 || checked[0] != "split-0" || checked[1] != "split-12" {
		t.Fatalf("missing original split scenarios: %v", checked)
	}
}

// The same explicit atomic-publication corrections used by the TS comparator:
// create 3→2, split 6→4, finish 8→5. No variable revision allowance.
func normalizeSplitCapture(t *testing.T, value any, predecessor bool) {
	t.Helper()
	if values, ok := value.([]any); ok {
		for _, item := range values {
			normalizeSplitCapture(t, item, predecessor)
		}
		return
	}
	row := obj(value)
	if row == nil {
		return
	}
	if row.Has("metadata") && row.Has("messages") && predecessor {
		metadata := obj(row.Get("metadata"))
		correction := map[float64]int{3: 2, 6: 4, 8: 5}
		revision, ok := correction[num(metadata.Get("revision"))]
		if !ok {
			t.Fatalf("unexpected original revision: %s", Encode(metadata))
		}
		metadata.Set("revision", revision)
	}
	if request := str(row.Get("request_id")); request == "mutation:fixture" || strings.HasPrefix(request, "run:run:after:") {
		if request != "mutation:fixture" && request != "run:run:after:1" {
			t.Fatalf("unexpected native split identity: %s", request)
		}
		row.Del("request_id")
	}
	if files := obj(row.Get("files")); files != nil {
		for _, name := range files.Keys() {
			if !strings.HasSuffix(name, ".md") {
				continue
			}
			file := obj(files.Get(name))
			text := str(file.Get("text"))
			chat, err := Parse(text)
			if err != nil {
				t.Fatal(err)
			}
			encoded, err := Serialize(chat)
			if err != nil || encoded != text {
				t.Fatal("canonical Markdown did not round-trip", err)
			}
			normalizeSplitCapture(t, chat, predecessor)
			encoded, err = Serialize(chat)
			if err != nil {
				t.Fatal(err)
			}
			file.Set("text", encoded)
		}
	}
	for _, item := range row.Values() {
		normalizeSplitCapture(t, item, predecessor)
	}
}
