package domains

import (
	"context"
	"errors"
	"fmt"
	conversations "github.com/aristath/go-conversations"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaReferencesObserveCurrentSoleOwnerAndRetainedTools(t *testing.T) {
	const first = "11111111-1111-1111-1111-111111111111"
	const second = "22222222-2222-2222-2222-222222222222"
	const unrelated = "33333333-3333-3333-3333-333333333333"
	runs := any([]any{j.New("id", "active-run", "reference", first)})
	active := any([]any{j.New("toolInvocation", j.New("name", "generate_image"), "args", j.New("reference", second), "media", j.New("observed", unrelated)), j.New("media", unrelated)})
	var unavailable bool
	h := New(t.TempDir(), t.TempDir(), "user-1", func(_ context.Context, action, user string, _ any) (any, error) {
		if user != "user-1" {
			t.Fatal("Reference snapshot lost its internal profile")
		}
		switch action {
		case "playbookReferences":
			if unavailable {
				return nil, errors.New("Runtime storage unavailable")
			}
			return runs, nil
		case "domainObservations":
			return j.New("active", active), nil
		default:
			t.Fatalf("Unexpected callback %s", action)
			return nil, nil
		}
	})
	defer h.Close()
	check := func(want ...string) string {
		t.Helper()
		value, err := h.currentMediaReferences(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		encoded := string(j.Encode(value))
		for _, id := range want {
			if !strings.Contains(encoded, id) {
				t.Fatalf("Missing live reference %s: %s", id, encoded)
			}
		}
		if strings.Contains(encoded, unrelated) {
			t.Fatal("Library observations pinned unrelated media", encoded)
		}
		return encoded
	}
	check(first, second)
	runs = []any{}
	active = []any{}
	if text := check(); strings.Contains(text, first) || strings.Contains(text, second) {
		t.Fatal("Stale accepted snapshot retained expired references", text)
	}
	for _, damage := range []string{"owner outage", "missing playbook inventory", "missing tool inventory"} {
		t.Run(damage, func(t *testing.T) {
			unavailable = damage == "owner outage"
			runs, active = []any{}, []any{}
			if damage == "missing playbook inventory" {
				runs = nil
			}
			if damage == "missing tool inventory" {
				active = nil
			}
			if value, err := h.currentMediaReferences(context.Background()); err == nil || value != nil {
				t.Fatal("Unavailable source became authoritative empty references", value, err)
			}
		})
	}
	unavailable = false
	runs, active = []any{j.New("reference", first)}, []any{}
	check(first)
}

func TestCanonicalMediaReferencesProtectAllChatFoldersAndOriginalRootsAfterReplacement(t *testing.T) {
	for _, scope := range []string{"chats", "user"} {
		t.Run(scope, func(t *testing.T) {
			root, app := t.TempDir(), t.TempDir()
			h := New(root, app, "user-1", nil)
			defer func() { h.Close() }()
			user := filepath.Join(root, "users/user-1")
			ids := []string{"11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "33333333-3333-3333-3333-333333333333"}
			const configured = "44444444-4444-4444-4444-444444444444"
			const pending = "55555555-5555-5555-5555-555555555555"
			const historical = "66666666-6666-6666-6666-666666666666"
			for index, folder := range []string{"", "archived", "workers"} {
				id := fmt.Sprintf("chat-%d", index)
				chat := j.New("metadata", j.New("format", 2, "id", id, "name", id, "name_source", "manual", "created_at", 1, "updated_at", 1, "agent_id", nil, "archived_at", nil, "meta", j.New()), "messages", []any{j.New("id", index+1, "session_id", id, "role", "assistant", "created_at", 1, "state", "final", "content", conversations.NormalizeContent(j.New("version", 1, "parts", []any{j.New("type", "image", "assetId", ids[index], "filename", "image.png", "mimeType", "image/png"), j.New("type", "tool_result", "id", "old", "name", "generate_image", "result", historical)})))})
				text, err := conversations.Serialize(chat)
				if err != nil {
					t.Fatal(err)
				}
				directory := filepath.Join(user, "chats", folder)
				if err := os.MkdirAll(directory, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(directory, id+".md"), []byte(text), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(user, "settings.json"), j.Encode(j.New("image", configured)), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(user, "actions"), 0700); err != nil {
				t.Fatal(err)
			}
			text, err := conversations.SerializeAction("pending", j.New("meta", j.New("id", "pending", "status", "pending", "deliveredAt", nil), "payloads", j.New("args.json", j.New("revision", 0, "value", j.New("reference", pending, "backend_job_id", "active-backend")))))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(user, "actions/pending.md"), []byte(text), 0600); err != nil {
				t.Fatal(err)
			}
			artifacts := filepath.Join(root, "playbooks/artifacts/history")
			if err := os.MkdirAll(artifacts, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(artifacts, "old.json"), j.Encode(j.New("assetId", historical)), 0600); err != nil {
				t.Fatal(err)
			}
			check := func() {
				t.Helper()
				value, err := h.mediaReferences(nil)
				if err != nil {
					t.Fatal(err)
				}
				encoded := string(j.Encode(value))
				for _, id := range append(ids, configured, pending) {
					if !strings.Contains(encoded, id) {
						t.Fatal("missing current reference", id, encoded)
					}
				}
				if strings.Contains(encoded, historical) || !strings.Contains(encoded, "active-backend") {
					t.Fatal("reference inventory included history or lost pending handle", encoded)
				}
			}
			check()
			mediaState, chatState := h.media.Checkpoint(), h.conversations.Checkpoint()
			source := user
			if scope == "chats" {
				source = filepath.Join(user, "chats")
			}
			held := filepath.Join(root, "original-"+scope)
			if err := os.Rename(source, held); err != nil {
				t.Fatal(err)
			}
			h.Close()
			h = New(root, app, "user-1", nil)
			h.media.Observe(mediaState)
			h.conversations.Observe(chatState)
			if value, err := h.mediaReferences(nil); err == nil || value != nil {
				t.Fatal("unavailable original became empty references", value, err)
			}
			if _, err := os.Stat(source); !os.IsNotExist(err) {
				t.Fatal("source outage bootstrapped replacement", err)
			}
			if err := os.Rename(held, source); err != nil {
				t.Fatal(err)
			}
			check()
		})
	}
}
