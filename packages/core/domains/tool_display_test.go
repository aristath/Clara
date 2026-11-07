package domains

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func displayCaptureCall(row *j.Object, kind string) *j.Object {
	for _, v := range values(row.Get("calls")) {
		call := objectValue(v)
		if call.Get("kind") == kind {
			return call
		}
	}
	return nil
}

func TestDisplayToolsMatchActualTypeScriptClientAndCallbacks(t *testing.T) {
	bytes, err := os.ReadFile("testdata/display-tool-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, raw := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(raw)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
				t.Fatal(err)
			}
			h := New(root, app, "user-1", nil)
			defer h.Close()
			if asset := objectValue(row.Get("asset")); asset != nil {
				options, _ := plainMedia(asset).(media.Record)
				options["filename"] = "saved.bin"
				options["buffer"] = true
				if _, err := h.media.Publish(filepath.Join(root, "users/user-1/assets"), strings.NewReader("abc"), options, 1000); err != nil {
					t.Fatal(err)
				}
			}
			if session := objectValue(row.Get("session")); session != nil {
				meta := j.New()
				if text := stringValue(session.Get("meta")); text != "" {
					value, err := j.Decode([]byte(text))
					if err != nil {
						t.Fatal(err)
					}
					meta = objectValue(value)
				}
				if session.Get("private") == true {
					meta.Set("privacy", j.New("private", true))
				}
				chat := thoughtChat(stringValue(session.Get("id")), meta, []any{})
				if session.Get("archived_at") != nil {
					objectValue(chat.Get("metadata")).Set("archived_at", float64(1700000001000))
				}
				if _, err := conversations.Write(filepath.Join(root, "users/user-1/chats"), chat, true, "", ""); err != nil {
					t.Fatal(err)
				}
			}
			name := stringValue(row.Get("name"))
			args := objectValue(row.Get("args"))
			var reply *j.Object
			if row.Get("mode") == "callback" {
				reply = h.beginDisplayTool(context.Background(), j.New("op", name, "args", args, "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", name)))
			} else {
				reply = h.InvokeTool(context.Background(), "user-1", name, args, j.New("callId", row.Get("label")))
			}
			requests, preparations, playbacks := 0, 0, 0
			for i := 0; i < 12; i++ {
				next := objectValue(reply.Get("next"))
				if next == nil || next.Get("completed") != nil {
					break
				}
				effect := objectValue(next.Get("effect"))
				fields := j.New("next", next)
				if effect != nil {
					outcome := j.New("result", row.Get("status"))
					switch effect.Get("kind") {
					case "display-request":
						requests++
						original := displayCaptureCall(row, "request")
						if original == nil || !strings.HasSuffix(stringValue(original.Get("url")), stringValue(effect.Get("path"))) || original.Get("method") != effect.Get("method") {
							t.Fatal("Request changed", string(j.Encode(effect)), string(j.Encode(row.Get("calls"))))
						}
						if file := objectValue(effect.Get("file")); file != nil {
							headers := objectValue(original.Get("headers"))
							bytes, err := base64.StdEncoding.DecodeString(stringValue(headers.Get("x-clara-display")))
							if err != nil {
								t.Fatal(err)
							}
							metadata, err := j.Decode(bytes)
							if err != nil {
								t.Fatal(err)
							}
							if !j.DeepEqual(file.Get("metadata"), metadata) || file.Get("size") != float64(3) || effect.Get("timeoutMs") != float64(120000) || !strings.HasPrefix(stringValue(file.Get("path")), root+string(os.PathSeparator)) {
								t.Fatal("Media metadata/ownership changed", string(j.Encode(effect)))
							}
						} else {
							actual, expected := objectValue(effect.Get("body")), objectValue(original.Get("body"))
							if expected.Has("link_id") {
								if len(stringValue(actual.Get("link_id"))) != 36 {
									t.Fatal("Opaque link is not UUID-shaped", string(j.Encode(effect)))
								}
								linkBytes, err := os.ReadFile(filepath.Join(root, "shared/phone-display-link.json"))
								if err != nil {
									t.Fatal(err)
								}
								link, err := j.Decode(linkBytes)
								if err != nil {
									t.Fatal(err)
								}
								if objectValue(link).Get("link") != actual.Get("link_id") || objectValue(link).Get("id") != args.Get("chat_id") {
									t.Fatal("Link lost source binding", string(linkBytes))
								}
								actual, expected = actual.Without("link_id"), expected.Without("link_id")
							}
							if !j.DeepEqual(actual, expected) {
								t.Fatal("Request body changed", string(j.Encode(effect)), string(j.Encode(original)))
							}
						}
						if row.Get("failure") == "request" {
							outcome = j.New("error", "Controlled phone disconnected")
						}
						if row.Get("failure") == "http" {
							outcome = j.New("error", "Controlled phone rejected command")
						}
					case "speech-prepare":
						preparations++
						original := displayCaptureCall(row, "prepare-speech")
						if original == nil || !j.DeepEqual(effect.Get("input"), original.Get("input")) {
							t.Fatal("Speech preparation changed", string(j.Encode(effect)))
						}
						outcome = j.New("result", j.New("mode", "custom", "input", "Controlled prepared speech", "language", "English"))
						if row.Get("failure") == "prepare" {
							outcome = j.New("error", "Controlled speech preparation failed")
						}
					case "display-speech":
						playbacks++
						if objectValue(effect.Get("speech")).Get("text") != "Hello" || objectValue(effect.Get("speech")).Get("input") != "Controlled prepared speech" {
							t.Fatal("Speech lost original/prepared input", string(j.Encode(effect)))
						}
						outcome = j.New("result", j.New("device", "controlled", "finish_reason", "stop", "output", "phone"))
						if row.Get("failure") == "speech" {
							outcome = j.New("error", "Controlled speech stream failed")
						}
					default:
						t.Fatal("Unexpected physical effect", string(j.Encode(effect)))
					}
					fields.Set("outcome", outcome)
				}
				reply = h.InvokeTool(context.Background(), "user-1", name, nil, fields)
			}
			expected := objectValue(row.Get("expected"))
			if reply.Get("error") != expected.Get("error") || !j.DeepEqual(reply.Get("result"), expected.Get("result")) {
				t.Fatalf("Native %s; predecessor %s", j.Encode(reply), j.Encode(expected))
			}
			expectedRequests, expectedPrepares, expectedPlays := 0, 0, 0
			for _, v := range values(row.Get("calls")) {
				call := objectValue(v)
				switch call.Get("kind") {
				case "request":
					if strings.HasSuffix(stringValue(call.Get("url")), "/attention") || strings.HasSuffix(stringValue(call.Get("url")), "/display") || name == "display_status" {
						expectedRequests++
					}
				case "prepare-speech":
					expectedPrepares++
				case "speech":
					expectedPlays++
				}
			}
			if requests != expectedRequests || preparations != expectedPrepares || playbacks != expectedPlays {
				t.Fatal("Physical choices changed", requests, preparations, playbacks, string(j.Encode(row.Get("calls"))))
			}
		})
	}
}

func TestDisplayLinkPublicationReplaysWithoutReplacingANewerLink(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := conversations.Write(filepath.Join(root, "users/user-1/chats"), thoughtChat("public", j.New(), []any{}), true, "", ""); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "shared/phone-display-link.json")
	if err := os.WriteFile(path, []byte(`{"link":"previous","id":"public"}`), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", nil)
	defer h.Close()
	first := h.InvokeTool(context.Background(), "user-1", "display_attention", j.New("message", "Hello", "chat_id", "public"), j.New("callId", "original-link"))
	prepared := objectValue(first.Get("next"))
	if prepared.Get("stage") != "display-link" {
		t.Fatal(string(j.Encode(first)))
	}
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	waiting := h.InvokeTool(context.Background(), "user-1", "display_attention", nil, j.New("next", prepared))
	if waiting.Get("storage") != true || objectValue(waiting.Get("next")).Get("stage") != "display-link" {
		t.Fatal("Known missing link became a fresh write", string(j.Encode(waiting)))
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("Missing known link was recreated", err)
	}
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	accepted := h.InvokeTool(context.Background(), "user-1", "display_attention", nil, j.New("next", prepared))
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	h.Close()
	replacement := New(root, app, "user-1", nil)
	defer replacement.Close()
	// Lose the accepted publication reply, keeping only its original plan.
	replay := replacement.InvokeTool(context.Background(), "user-1", "display_attention", nil, j.New("next", prepared))
	after, err := os.ReadFile(path)
	if err != nil || string(before) != string(after) || !j.DeepEqual(objectValue(replay.Get("next")).Get("effect"), objectValue(accepted.Get("next")).Get("effect")) {
		t.Fatal("Publication replay changed the accepted link", string(j.Encode(replay)), err)
	}
	newer := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "display_attention", j.New("chat_id", "public"), j.New("callId", "newer-link"))
	if objectValue(objectValue(newer.Get("next")).Get("effect")).Get("kind") != "display-request" {
		t.Fatal(string(j.Encode(newer)))
	}
	newerBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	conflict := replacement.InvokeTool(context.Background(), "user-1", "display_attention", nil, j.New("next", prepared))
	after, err = os.ReadFile(path)
	if err != nil || string(after) != string(newerBytes) || conflict.Get("error") == nil || objectValue(conflict.Get("next")).Get("effect") != nil {
		t.Fatal("Old link plan replaced a newer accepted link", string(j.Encode(conflict)), err)
	}
}

func TestIndependentDisplayCallsRetainKnownSharedDirectoryAndLink(t *testing.T) {
	for _, missing := range []string{"shared", "link"} {
		for _, restart := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s-restart-%t", missing, restart), func(t *testing.T) {
				root := t.TempDir()
				app, _ := filepath.Abs("../../..")
				shared := filepath.Join(root, "shared")
				if err := os.Mkdir(shared, 0700); err != nil {
					t.Fatal(err)
				}
				if _, err := conversations.Write(filepath.Join(root, "users/user-1/chats"), thoughtChat("public", j.New(), []any{}), true, "", ""); err != nil {
					t.Fatal(err)
				}
				h := New(root, app, "user-1", nil)
				defer func() { h.Close() }()
				prepare := func(source *j.Object) *j.Object {
					return h.displayApplication(context.Background(), "user-1", j.New("op", "prepare", "name", "display_attention", "args", j.New("chat_id", "public"), "source", source))
				}
				first := prepare(nil)
				accepted := h.displayApplication(context.Background(), "user-1", objectValue(first.Get("next")))
				if accepted.Get("result") == nil {
					t.Fatal(string(j.Encode(accepted)))
				}
				observed := objectValue(accepted.Get("source"))
				if restart {
					h.Close()
					h = New(root, app, "user-1", nil)
					if err := h.observeSource(observed); err != nil {
						t.Fatal(err)
					}
				}
				target := shared
				if missing == "link" {
					target = filepath.Join(shared, "phone-display-link.json")
				}
				if err := os.Rename(target, target+".held"); err != nil {
					t.Fatal(err)
				}
				if missing == "shared" {
					if err := os.Mkdir(shared, 0700); err != nil {
						t.Fatal(err)
					}
				}
				// A delayed root-only observation must not erase a known child.
				failed := prepare(observed.Without("shared", "phoneLink"))
				if failed.Get("storage") != true || objectValue(failed.Get("next")).Get("stage") == "display-link" {
					t.Fatal("Known missing phone state became a fresh link", string(j.Encode(failed)))
				}
				if _, err := os.Stat(filepath.Join(shared, "phone-display-link.json")); !os.IsNotExist(err) {
					t.Fatal("Unavailable link was recreated", err)
				}
				status := h.displayApplication(context.Background(), "user-1", j.New("op", "prepare", "name", "display_status"))
				if status.Get("result") == nil {
					t.Fatal("Unrelated phone status was blocked", string(j.Encode(status)))
				}
				if missing == "shared" {
					if err := os.Remove(shared); err != nil {
						t.Fatal(err)
					}
				}
				if err := os.Rename(target+".held", target); err != nil {
					t.Fatal(err)
				}
				repaired := prepare(objectValue(failed.Get("source")))
				finished := h.displayApplication(context.Background(), "user-1", objectValue(repaired.Get("next")))
				if finished.Get("result") == nil {
					t.Fatal("Restored original phone state did not resume", string(j.Encode(finished)))
				}
			})
		}
	}
}

func TestPhoneTargetRetainsKnownMissingSourceButRecognizesCanonicalDeletion(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	directory := filepath.Join(root, "users/user-1/chats")
	if _, err := conversations.Write(directory, thoughtChat("public", j.New(), []any{}), true, "", ""); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", nil)
	defer h.Close()
	if failure := h.publicDisplayChat("public"); failure != nil {
		t.Fatal(string(j.Encode(failure)))
	}
	checkpoint, summaries := h.conversations.Checkpoint(), h.conversations.SummaryCheckpoint()
	path, err := conversations.Path(directory, "public")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	h.Close()
	replacement := New(root, app, "user-1", nil)
	defer replacement.Close()
	replacement.conversations.Observe(checkpoint)
	replacement.conversations.ObserveSummaries(summaries)
	failure := replacement.publicDisplayChat("public")
	if failure.Get("storage") != true {
		t.Fatal("Known missing conversation became absence", string(j.Encode(failure)))
	}
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	if failure := replacement.publicDisplayChat("public"); failure != nil {
		t.Fatal("Repair did not recover", string(j.Encode(failure)))
	}
	deleted := replacement.conversationToolCall(j.New("action", "mutation", "command", "delete", "directory", directory, "sessionId", "public", "now", float64(1700000001000)))
	if deleted.Get("error") != nil {
		t.Fatal(string(j.Encode(deleted)))
	}
	failure = replacement.publicDisplayChat("public")
	if failure.Get("storage") == true || failure.Get("error") == nil {
		t.Fatal("Canonical deletion became repairable source loss", string(j.Encode(failure)))
	}
}
