package domains

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSystemContextGathersNativeSourcesAndOnlyRequestsVisibleProviders(t *testing.T) {
	root := t.TempDir()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	providers := []string{}
	weatherUnavailable := false
	p := NewExecutionProvider(root, nil)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := p.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "sounds" {
			return p.Call(context.Background(), action, user, args)
		}
		if action != "contextProvider" || user != "user-1" {
			t.Fatalf("unexpected callback %s %s", action, user)
		}
		provider := stringValue(objectValue(args).Get("provider"))
		providers = append(providers, provider)
		switch provider {
		case "weather":
			if weatherUnavailable {
				return nil, fmt.Errorf("controlled weather outage")
			}
			return "14°C, overcast", nil
		}
		t.Fatalf("unexpected provider %s", provider)
		return nil, nil
	})
	defer h.Close()
	catalog, err := h.soundQuery(t.Context(), "user-1", j.New("op", "load"))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(values(objectValue(catalog).Get("recordings"))[0]).Set("name", "context-source")
	objectValue(catalog).Set("presets", []any{j.New("name", "marker", "description", "SOUND_MARKER", "sequence", "context-source pause-10ms", "enabled", true)})
	prepared, err := h.soundQuery(t.Context(), "user-1", j.New("op", "prepare-save", "value", catalog))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.soundQuery(t.Context(), "user-1", j.New("op", "publish", "plan", prepared)); err != nil {
		t.Fatal(err)
	}
	contextImageRecipe(t, root)
	if err := os.WriteFile(filepath.Join(root, "CONTEXT.md"), []byte("{{IS_CHAT}} {{SPEECH_AVAILABLE}} {{SOUND_CATALOG}} {{IMAGE_MODELS}} {{IMAGE_STYLE_PRESETS}} {{#RUNTIME_CONTEXT}}{{ROOM}}{{/RUNTIME_CONTEXT}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	input := j.New("workspace", "/tmp", "settings", j.New(), "availableTools", []any{"generate_speech", "play_sfx"}, "visibleTools", []any{"edit_image"}, "mcpHandles", []any{j.New("name", "weather", "tools", []any{j.New("name", "get_weather_details")})})
	snapshot, err := h.systemContext(context.Background(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	values := objectValue(snapshot.Get("values"))
	if values.Get("IS_CHAT") != true || values.Get("SPEECH_AVAILABLE") != true || !strings.Contains(stringValue(values.Get("SOUND_CATALOG")), "SOUND_MARKER") || !strings.Contains(stringValue(values.Get("ROOM")), "Outside in Corinth: 14°C, overcast.") {
		t.Fatal(string(j.Encode(snapshot)))
	}
	if strings.Join(providers, ",") != "weather" || !strings.Contains(stringValue(values.Get("IMAGE_STYLE_PRESETS")), "watercolor | Soft watercolor style") {
		t.Fatal(providers, string(j.Encode(snapshot)))
	}
	weatherUnavailable = true
	snapshot, err = h.systemContext(context.Background(), "user-1", input)
	if err != nil || strings.Contains(stringValue(objectValue(snapshot.Get("values")).Get("ROOM")), "Outside in Corinth") {
		t.Fatal("Weather outage blocked context or invented weather", snapshot, err)
	}
	providers = nil
	if err := os.WriteFile(filepath.Join(root, "CONTEXT.md"), []byte("Custom context {{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	input.Set("kind", "tool")
	snapshot, err = h.systemContext(context.Background(), "user-1", input)
	if err != nil || len(providers) != 0 || objectValue(snapshot.Get("values")).Get("IMAGE_MODELS") != nil {
		t.Fatal(snapshot, providers, err)
	}
	providers = nil
	if err := os.WriteFile(filepath.Join(root, "CONTEXT.md"), []byte("{{IMAGE_MODELS}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	input.Set("toolsEnabled", false)
	snapshot, err = h.systemContext(context.Background(), "user-1", input)
	if err != nil || len(providers) != 0 || objectValue(snapshot.Get("values")).Get("IMAGE_MODELS") != nil || objectValue(snapshot.Get("values")).Get("IS_CHAT") != false {
		t.Fatal(snapshot, providers, err)
	}
}

func TestBriefRuntimeIncludesOnlyImminentItemsAndKeepsDetailsQueryable(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	client := &agendaClient{h: h}
	now := time.Date(2026, 11, 9, 12, 0, 0, 0, time.UTC)
	create := func(domain string, item *j.Object) {
		t.Helper()
		_, err := client.call(t, j.New("domain", domain, "directory", filepath.Join(h.root, "shared", domain), "op", "create", "input", item))
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, item := range []*j.Object{
		j.New("title", "Undated project", "description", "UNDATED_DETAILS"),
		j.New("title", "Later reminder", "dueAt", now.Add(48*time.Hour).Format(time.RFC3339)),
		j.New("title", "Imminent reminder", "dueAt", now.Add(time.Hour).Format(time.RFC3339), "description", "TODO_DETAILS"),
		j.New("title", "Overdue reminder", "dueAt", now.Add(-time.Hour).Format(time.RFC3339)),
		j.New("title", "Partial-date reminder", "dueAt", now.Format(time.RFC3339)),
	} {
		create("todos", item)
	}
	// Simulate a legacy partial date without asking the write API to create one.
	path := filepath.Join(h.root, "shared/todos/active/5.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	objectValue(decoded).Set("dueAt", j.New("year", float64(2026)))
	if err := os.WriteFile(path, j.Encode(decoded), 0600); err != nil {
		t.Fatal(err)
	}
	for _, item := range []*j.Object{
		j.New("title", "Past appointment", "at", now.Add(-48*time.Hour).Format(time.RFC3339), "duration", "PT1H"),
		j.New("title", "Later appointment", "at", now.Add(48*time.Hour).Format(time.RFC3339), "duration", "PT1H"),
		j.New("title", "Ongoing appointment", "at", now.Add(-30*time.Minute).Format(time.RFC3339), "duration", "PT1H"),
		j.New("title", "Imminent appointment", "at", now.Add(time.Hour).Format(time.RFC3339), "duration", "PT1H", "description", "EVENT_DETAILS", "metadata", j.New("calendarSync", j.New("uid", "PRIVATE_SYNC_ID"))),
	} {
		create("events", item)
	}
	input := j.New("brief", true, "now", float64(now.UnixMilli()))
	todos := h.contextTodos(context.Background(), input)
	if !strings.Contains(todos, "Imminent reminder") || !strings.Contains(todos, "Overdue reminder") || !strings.Contains(todos, "Partial-date reminder") || strings.Contains(todos, "Undated project") || strings.Contains(todos, "Later reminder") || strings.Contains(todos, "TODO_DETAILS") {
		t.Fatal(todos)
	}
	if strings.Index(todos, "Overdue reminder") > strings.Index(todos, "Imminent reminder") {
		t.Fatal("reminders were not ordered by due time", todos)
	}
	events, err := h.contextEvents(context.Background(), input)
	if err != nil || !strings.Contains(events, "Ongoing appointment") || !strings.Contains(events, "Imminent appointment") || strings.Contains(events, "Past appointment") || strings.Contains(events, "Later appointment") || strings.Contains(events, "EVENT_DETAILS") || strings.Contains(events, "PRIVATE_SYNC_ID") {
		t.Fatal(events, err)
	}
	input.Set("brief", false)
	fullTodos := h.contextTodos(context.Background(), input)
	fullEvents, err := h.contextEvents(context.Background(), input)
	if err != nil || !strings.Contains(fullTodos, "TODO_DETAILS") || !strings.Contains(fullTodos, "Undated project") || !strings.Contains(fullEvents, "EVENT_DETAILS") || !strings.Contains(fullEvents, "Past appointment") || !strings.Contains(fullEvents, "Later appointment") {
		t.Fatal("brief projection changed available source details", fullTodos, fullEvents, err)
	}
	input.Set("brief", true)
	if err := os.Remove(filepath.Join(h.root, "shared/todos/state.json")); err != nil {
		t.Fatal(err)
	}
	// A damaged index must not turn readable reminder records into an empty result.
	if err := os.Mkdir(filepath.Join(h.root, "shared/todos/state.json"), 0700); err != nil {
		t.Fatal(err)
	}
	if text := h.contextTodos(context.Background(), input); !strings.Contains(text, "Imminent reminder") {
		t.Fatal(text)
	}
	unavailable := agendaApplication(t, t.TempDir())
	if err := os.MkdirAll(filepath.Join(unavailable.root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(unavailable.root, "shared/todos"), []byte("unavailable directory"), 0600); err != nil {
		t.Fatal(err)
	}
	if text := unavailable.contextTodos(context.Background(), input); !strings.Contains(text, "temporarily unavailable") {
		t.Fatal("unreadable storage was reported as empty", text)
	}
}

func TestBriefRuntimePresenceKeepsFiveLatestStates(t *testing.T) {
	h := agendaApplication(t, t.TempDir())
	states := []string{"OLDEST_STATE", "STATE_TWO", "STATE_THREE", "STATE_FOUR", "STATE_FIVE", "LATEST_STATE"}
	for i, text := range states {
		result := finishDomain(h, j.New("domain", "presence", "op", "write", "text", text, "invocationId", text, "at", float64(1000+i*1000)))
		if result.Has("error") {
			t.Fatal(result)
		}
	}
	settings := j.New("presenceContextMessages", float64(12))
	room := h.contextRoom(context.Background(), "user-1", settings, j.New("brief", true))
	if strings.Contains(room, "OLDEST_STATE") {
		t.Fatal(room)
	}
	for _, text := range states[1:] {
		if !strings.Contains(room, text) {
			t.Fatal("one of the five latest states was omitted", room)
		}
	}
	room = h.contextRoom(context.Background(), "user-1", settings, j.New())
	if !strings.Contains(room, "LATEST_STATE") || !strings.Contains(room, "OLDEST_STATE") {
		t.Fatal("historical presence became unavailable", room)
	}
	snapshot, err := h.systemContext(context.Background(), "user-1", j.New("kind", "chat", "settings", settings))
	if err != nil || strings.Contains(stringValue(objectValue(snapshot.Get("values")).Get("ROOM")), "OLDEST_STATE") || !strings.Contains(stringValue(objectValue(snapshot.Get("values")).Get("ROOM")), "STATE_TWO") {
		t.Fatal("ordinary chat did not select the brief runtime", snapshot, err)
	}
	settings.Set("presenceContextMessages", float64(2))
	room = h.contextRoom(context.Background(), "user-1", settings, j.New("brief", true))
	if !strings.Contains(room, "STATE_TWO") {
		t.Fatal("ordinary chat retained fewer than five available entries", room)
	}
	settings.Set("presenceContextMessages", float64(0))
	room = h.contextRoom(context.Background(), "user-1", settings, j.New("brief", true))
	if strings.Contains(room, "LATEST_STATE") {
		t.Fatal("brief runtime overrode disabled presence", room)
	}
}

func TestDamagedImageRecipeDoesNotBlockContext(t *testing.T) {
	root := t.TempDir()
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		t.Fatalf("Image catalog must remain native: %s %v", action, args)
		return nil, nil
	})
	defer h.Close()
	contextImageRecipe(t, root)
	if err := os.WriteFile(filepath.Join(root, "playbooks/generate-clara-image/recipe.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "CONTEXT.md"), []byte("Keep working. {{#IMAGE_MODELS}}{{IMAGE_MODELS}}{{/IMAGE_MODELS}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	snapshot, err := h.systemContext(context.Background(), "user-1", j.New("kind", "tool", "visibleTools", []any{"generate_image"}))
	if err != nil || objectValue(snapshot.Get("values")).Get("IMAGE_MODELS") != nil {
		t.Fatal(snapshot, err)
	}
}

func contextImageRecipe(t *testing.T, root string) {
	t.Helper()
	directory := filepath.Join(root, "playbooks/generate-clara-image")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{
		"playbook.js":  "// Controlled editable image recipe.",
		"recipe.json":  `{"default_model":"fixture","models":{"fixture":{"name":"Fixture","pipeline":"drawing"}},"pipelines":{"drawing":{"config":"drawing.json","prepare":"prepare.sh","render":"render.sh","files":[]}}}`,
		"drawing.json": `{"operations":["generate"],"defaults":{},"fields":[{"key":"presets","catalog":"presets.json"}],"properties":{"generate":{"presets":{"type":"array","items":{"type":"object"}}}}}`,
		"presets.json": `[{"id":"watercolor","name":"Soft watercolor style","kind":"style"}]`,
	} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
}
