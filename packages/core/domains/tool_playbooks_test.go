package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolPreparationRetainsKnownSettingsWhenItsFirstReadIsUnavailable(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, name := range []string{"generate_image", "spawn_agent", "inner-generate_image", "inner-spawn_agent"} {
		t.Run(name, func(t *testing.T) {
			toolContext := j.New("callId", "known-settings-prepare")
			var inner bool
			if name, inner = strings.CutPrefix(name, "inner-"); inner {
				toolContext.Set("profile", "inner_thought")
			}
			root := t.TempDir()
			state := j.New("active", []any{})
			effect := func(_ context.Context, action, _ string, input any) (any, error) {
				if action != "domainObservations" {
					t.Fatalf("Unexpected physical effect: %s", action)
				}
				fields := objectValue(input)
				if fields.Has("observation") {
					state.Set("observation", j.Clone(fields.Get("observation")))
				}
				if pending := fields.Get("pending"); pending != nil {
					state.Set("active", []any{j.Clone(pending)})
				}
				return j.Clone(state), nil
			}
			h := New(root, app, "user-1", effect)
			defer h.Close()
			if reply := h.setting("user-1", "save-device", j.New("defaultModel", "retained-original-model", "toolPermissions", j.New("profiles", j.New("inner_thought", j.New("tools", j.New("generate_image", "allow", "spawn_agent", "allow")))))); reply.Get("error") != nil {
				t.Fatal(string(j.Encode(reply)))
			}
			path := filepath.Join(root, "shared/settings.json")
			if err := os.Rename(path, path+"-held"); err != nil {
				t.Fatal(err)
			}
			first := h.InvokeTool(context.Background(), "user-1", name, j.New("prompt", "Retained request"), toolContext)
			if first.Get("retryable") != true || objectValue(first.Get("next")).Get("effect") != nil {
				t.Fatal("Started an effect without its settings", string(j.Encode(first)))
			}
			replacement := New(root, app, "user-1", effect)
			defer replacement.Close()
			if err := replacement.restoreObservations(context.Background()); err != nil {
				t.Fatal(err)
			}
			if lost := replacement.setting("user-1", "load", nil); lost.Get("error") == nil {
				t.Fatal("A failed preparation lost the already known settings source")
			}
			if err := os.Rename(path+"-held", path); err != nil {
				t.Fatal(err)
			}
			if restored := replacement.setting("user-1", "load", nil); restored.Get("error") != nil || objectValue(restored.Get("result")).Get("defaultModel") != "retained-original-model" {
				t.Fatal("Original settings did not recover", string(j.Encode(restored)))
			}
			if name == "generate_image" {
				repaired := replacement.InvokeTool(context.Background(), "user-1", name, j.New("prompt", "A newer request"), j.New("callId", "known-settings-prepare"))
				if repaired.Get("error") != nil || objectValue(objectValue(objectValue(repaired.Get("next")).Get("effect")).Get("inputs")).Get("prompt") != "Retained request" {
					t.Fatal("Preparation lost its original request after repair", string(j.Encode(repaired)))
				}
			}
		})
	}
}
