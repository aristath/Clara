package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSystemContextGathersNativeSourcesAndOnlyRequestsVisibleProviders(t *testing.T) {
	root := t.TempDir()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	providers := []string{}
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "contextProvider" || user != "user-1" {
			t.Fatalf("unexpected callback %s %s", action, user)
		}
		provider := stringValue(objectValue(args).Get("provider"))
		providers = append(providers, provider)
		switch provider {
		case "image-catalog":
			return j.New("recipe", j.New("default_model", "fixture"), "models", []any{j.New("id", "fixture", "name", "Fixture")}, "choices", j.New("fixture", []any{j.New("id", "watercolor", "name", "Soft watercolor style", "field", "styles", "tags", []any{"art"})}), "warnings", []any{}), nil
		case "sound-catalog":
			return "SOUND_MARKER", nil
		case "weather":
			return "14°C, overcast", nil
		}
		t.Fatalf("unexpected provider %s", provider)
		return nil, nil
	})
	defer h.Close()
	if err := os.WriteFile(filepath.Join(root, "CONTEXT.md"), []byte("{{IS_CHAT}} {{SPEECH_AVAILABLE}} {{SOUND_CATALOG}} {{#RUNTIME_CONTEXT}}{{ROOM}}{{/RUNTIME_CONTEXT}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	input := j.New("workspace", "/tmp", "settings", j.New(), "availableTools", []any{"generate_speech", "play_sfx"}, "visibleTools", []any{"edit_image"}, "mcpHandles", []any{j.New("name", "weather", "tools", []any{j.New("name", "get_weather_details")})})
	snapshot, err := h.systemContext(context.Background(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	values := objectValue(snapshot.Get("values"))
	if values.Get("IS_CHAT") != true || values.Get("SPEECH_AVAILABLE") != true || values.Get("SOUND_CATALOG") != "SOUND_MARKER" || !strings.Contains(stringValue(values.Get("ROOM")), "Outside in Corinth: 14°C, overcast.") {
		t.Fatal(string(j.Encode(snapshot)))
	}
	if strings.Join(providers, ",") != "image-catalog,sound-catalog,weather" || !strings.Contains(stringValue(snapshot.Get("images")), "watercolor | Soft watercolor style [art]") || !strings.Contains(stringValue(snapshot.Get("compactImages")), "watercolor | Soft watercolor style") {
		t.Fatal(providers, string(j.Encode(snapshot)))
	}
	providers = nil
	input.Set("kind", "tool")
	input.Set("toolsEnabled", false)
	snapshot, err = h.systemContext(context.Background(), "user-1", input)
	if err != nil || len(providers) != 0 || snapshot.Get("images") != "" || objectValue(snapshot.Get("values")).Get("IS_CHAT") != false {
		t.Fatal(snapshot, providers, err)
	}
}
