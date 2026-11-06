package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeToolAuthorizationRetainsItsStageUntilConversationMetadataIsRepaired(t *testing.T) {
	for _, scenario := range []struct{ stage, fault string }{{"registered", "missing"}, {"registered", "damaged"}, {"paths", "missing"}, {"paths", "damaged"}} {
		t.Run(scenario.stage+"-"+scenario.fault, func(t *testing.T) {
			stage := scenario.stage
			root, directory := t.TempDir(), t.TempDir()
			app, _ := filepath.Abs("../../..")
			h := New(root, app, "user-1", nil)
			t.Cleanup(h.Close)
			chat := j.New("metadata", j.New("format", 2, "id", "auth", "name", "Authorization", "name_source", "manual", "created_at", 1000, "updated_at", 1000, "agent_id", nil, "archived_at", nil, "meta", j.New("advanced_tools_enabled", true)), "messages", []any{})
			if _, err := conversations.Write(directory, chat, true, "", ""); err != nil {
				t.Fatal(err)
			}
			scope := j.New("profile", "chat", "sessionId", "auth", "settings", j.New())
			if failure := h.authorizeNativeTool(j.New("directory", directory, "userId", "user-1", "scope", scope, "name", "write_file")); failure != nil {
				t.Fatal(string(j.Encode(failure)))
			}
			path := filepath.Join(root, "accepted.txt")
			args := j.New("path", path, "content", "Preserve the original request")
			fields := j.New("callId", "repair-auth", "directory", directory, "permissionScope", scope)
			if stage == "registered" {
				fields.Set("prepareOnly", true)
			} else {
				args.Set("path", `Playbook_CWD("workflow")/accepted.txt`)
				fields.Set("cwdResolver", true)
			}
			initial := h.InvokeTool(context.Background(), "user-1", "write_file", args, fields)
			next := objectValue(initial.Get("next"))
			if next.Get("stage") != stage {
				t.Fatal(string(j.Encode(initial)))
			}
			if stage == "paths" && objectValue(next.Get("effect")).Get("kind") != "playbook-cwd" {
				t.Fatal(string(j.Encode(initial)))
			}
			metadata := filepath.Join(directory, "auth.md")
			if err := os.Rename(metadata, metadata+"-original"); err != nil {
				t.Fatal(err)
			}
			if scenario.fault == "damaged" {
				if err := os.WriteFile(metadata, []byte("Unreadable authorization metadata"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			resume := j.New("next", next)
			if stage == "registered" {
				resume.Set("dispatch", true)
			} else {
				resume.Set("outcome", j.New("result", root))
			}
			waiting := h.InvokeTool(context.Background(), "user-1", "write_file", nil, resume)
			held := objectValue(waiting.Get("next"))
			if waiting.Get("error") == nil || waiting.Get("storage") != true || waiting.Get("retryable") != true || held.Get("stage") != stage || held.Get("completed") != nil {
				t.Fatalf("Metadata outage became a definitive outcome: %s", j.Encode(waiting))
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("Tool ran before authorization recovered: %v", err)
			}
			if err := os.Rename(metadata+"-original", metadata); err != nil {
				t.Fatal(err)
			}
			repaired := invokeUntilCompleted(t, h, context.Background(), "user-1", "write_file", nil, j.New("next", held, "dispatch", true))
			if repaired.Get("error") != nil {
				t.Fatal(string(j.Encode(repaired)))
			}
			data, err := os.ReadFile(path)
			if err != nil || string(data) != "Preserve the original request" {
				t.Fatalf("Original request was lost: %q %v", data, err)
			}
			denied := h.authorizeNativeTool(j.New("directory", directory, "userId", "user-1", "scope", scope.Copy().Merge(j.New("settings", j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "deny")))))), "name", "write_file"))
			if !strings.Contains(stringValue(denied.Get("error")), "denied") || denied.Get("retryable") != nil || denied.Get("storage") != nil {
				t.Fatalf("Permission denial became recoverable: %s", j.Encode(denied))
			}
			deleted := h.conversations.Call(j.New("op", "autonomy", "action", "mutation", "command", "delete", "directory", directory, "sessionId", "auth", "now", float64(2000)), nil)
			if deleted.Get("error") != nil || objectValue(deleted.Get("value")).Get("error") != nil {
				t.Fatal(string(j.Encode(deleted)))
			}
			absent := h.authorizeNativeTool(j.New("directory", directory, "userId", "user-1", "scope", scope, "name", "write_file"))
			if absent.Get("error") == nil || absent.Get("retryable") != nil || absent.Get("storage") != nil {
				t.Fatalf("Explicit deletion became a source outage: %s", j.Encode(absent))
			}
		})
	}
}
