package domains

import (
	"context"

	"fmt"
	"os"
	"path/filepath"

	"testing"

	conversations "github.com/aristath/go-conversations"

	j "github.com/aristath/go-storage/jsonvalue"
)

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
