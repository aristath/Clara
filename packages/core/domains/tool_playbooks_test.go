package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func mediaPlaybookPredecessor(t *testing.T) []any {
	t.Helper()
	data, err := os.ReadFile("testdata/tool-playbooks-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return values(objectValue(decoded).Get("captures"))
}

func TestMediaPlaybookOutcomesMatchActualTypeScript(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, value := range mediaPlaybookPredecessor(t) {
		row := objectValue(value)
		physical := false
		for _, call := range values(row.Get("calls")) {
			kind := objectValue(call).Get("kind")
			physical = physical || kind == "manual" || kind == "nested"
		}
		if !physical {
			continue // These predecessor failures occur before the physical boundary.
		}
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			h := New(t.TempDir(), app, "user-1", nil)
			defer h.Close()
			expected := objectValue(row.Get("expected"))
			outcome := j.New("result", row.Get("raw"))
			if expected.Get("error") == "Existing owner unavailable" || expected.Get("error") == "Nested owner unavailable" {
				outcome = j.New("error", expected.Get("error"))
			}
			name := stringValue(row.Get("name"))
			frame := j.New("domain", "tool", "op", name, "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", name), "effect", j.New("kind", "tool-playbook"))
			cancelled, cancel := context.WithCancel(context.Background())
			cancel()
			reply := h.InvokeTool(cancelled, "user-1", name, nil, j.New("next", frame, "outcome", outcome))
			if reply.Get("error") != expected.Get("error") || !j.DeepEqual(reply.Get("result"), expected.Get("result")) {
				t.Fatalf("got %s; predecessor %s", j.Encode(reply), j.Encode(expected))
			}
			replacement := New(h.root, app, "user-1", nil)
			defer replacement.Close()
			replayed := replacement.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", reply.Get("next")))
			if replayed.Get("error") != expected.Get("error") || !j.DeepEqual(replayed.Get("result"), expected.Get("result")) || objectValue(replayed.Get("next")).Get("effect") != nil {
				t.Fatal("Owner replacement changed an accepted media outcome", string(j.Encode(replayed)))
			}
		})
	}
}

func TestMediaPlaybookPreparationMatchesActualTypeScript(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, value := range mediaPlaybookPredecessor(t)[:6] {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			h := New(t.TempDir(), app, "user-1", nil)
			defer h.Close()
			var reply *j.Object
			name := stringValue(row.Get("name"))
			if row.Get("mode") == "callback" {
				reply = h.beginMediaPlaybookTool(context.Background(), j.New("op", name, "args", row.Get("args"), "toolInvocation", j.New("name", name, "user", "user-1"), "callId", row.Get("label")))
			} else {
				reply = h.InvokeTool(context.Background(), "user-1", name, objectValue(row.Get("args")), j.New("callId", row.Get("label")))
			}
			effect := objectValue(objectValue(reply.Get("next")).Get("effect"))
			call := objectValue(values(row.Get("calls"))[0])
			input := objectValue(call.Get("input"))
			if reply.Get("error") != nil || effect.Get("kind") != "tool-playbook" || effect.Get("playbookId") != input.Get("playbookId") || !j.DeepEqual(effect.Get("inputs"), objectValue(input.Get("body")).Get("inputs")) {
				t.Fatalf("got %s; original physical request %s", j.Encode(reply), j.Encode(call))
			}
			settings := h.setting("user-1", "load", nil)
			if !j.DeepEqual(effect.Get("settings"), settings.Get("result")) || effect.Has("scope") {
				t.Fatal("Physical effect did not carry the same authoritative settings", string(j.Encode(effect)))
			}
		})
	}
}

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
