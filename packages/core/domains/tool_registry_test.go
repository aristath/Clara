package domains

import (
	"context"

	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestCopiedToolDefinitionsRetainTheirSourceAcrossOutageAndOwnerLoss(t *testing.T) {
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	parent := t.TempDir()
	root := filepath.Join(parent, "data")
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	query := j.New("op", "definition", "name", "generate_video")
	if reply := h.toolRegistry(query); reply.Get("error") != nil || reply.Get("result") == nil {
		t.Fatal("never-created user data cannot read bundled definitions", string(j.Encode(reply)))
	}
	directory := filepath.Join(root, "playbooks/generate-clara-video")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	definition := j.New("type", "function", "function", j.New("name", "generate_video", "description", "Customized video tool", "parameters", j.New("type", "object", "properties", j.New())))
	if err := os.WriteFile(filepath.Join(directory, "tools.json"), j.Encode(j.New("generate_video", definition)), 0600); err != nil {
		t.Fatal(err)
	}
	first := h.toolRegistry(query)
	if !j.DeepEqual(first.Get("result"), definition) || first.Get("source") == nil {
		t.Fatal(string(j.Encode(first)))
	}
	query.Set("source", first.Get("source"))
	if err := os.Rename(root, root+"-saved"); err != nil {
		t.Fatal(err)
	}
	fresh := New(root, app, "user-1", nil)
	t.Cleanup(fresh.Close)
	for _, owner := range []*Handler{h, fresh} {
		if reply := owner.toolRegistry(query); reply.Get("error") == nil || reply.Get("result") != nil {
			t.Fatal("unavailable copied schema became a bundled default", string(j.Encode(reply)))
		}
	}
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if reply := fresh.toolRegistry(query); reply.Get("error") == nil {
		t.Fatal("replacement directory became authoritative", string(j.Encode(reply)))
	}
	discovery := fresh.toolRegistry(j.New("op", "definitions", "source", first.Get("source")))
	seen := map[string]bool{}
	for _, value := range arrayValue(discovery.Get("result")) {
		seen[stringValue(objectValue(objectValue(value).Get("function")).Get("name"))] = true
	}
	if !seen["read_doc"] || seen["generate_video"] || discovery.Get("error") != nil {
		t.Fatal("copied-definition outage prevented healthy static tools", string(j.Encode(discovery)))
	}
	if err := os.Remove(root); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root+"-saved", root); err != nil {
		t.Fatal(err)
	}
	if reply := fresh.toolRegistry(query); reply.Get("error") != nil || !strings.Contains(string(j.Encode(reply.Get("result"))), "Customized video tool") {
		t.Fatal("original definition did not recover", string(j.Encode(reply)))
	}
}

func TestNativeToolAdmissionWaitsForItsOriginalCopiedSchemaAndNamedMetadata(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(j.String(manual), func(t *testing.T) {
			observe := nativeTestObservations()
			effect := func(_ context.Context, action, _ string, input any) (any, error) {
				if action != "domainObservations" {
					t.Fatal("definition admission executed a physical action", action)
				}
				return observe(input), nil
			}
			h := New(t.TempDir(), contextApp(t), "user-1", effect)
			t.Cleanup(h.Close)
			base := j.New("corePlaybookDir", filepath.Join(h.appRoot, "data/playbooks"), "userPlaybookDir", filepath.Join(h.root, "playbooks"))
			if _, err := h.definitions.DefinitionRequest(base.Copy().Merge(j.New("op", "copy", "args", []any{"generate-clara-video"}))); err != nil {
				t.Fatal(err)
			}
			metadata := j.New("name", "Custom pending workflow", "verbatimInputs", []any{"custom"})
			if _, err := h.definitions.DefinitionRequest(base.Copy().Merge(j.New("op", "writeFile", "args", []any{"generate-clara-video", "playbook.json", string(j.Encode(metadata))}))); err != nil {
				t.Fatal(err)
			}
			name := "generate_video"
			args := j.New("prompt", "Keep this task")
			if manual {
				name, args = "run_playbook", j.New("playbook_id", "Custom pending workflow", "inputs", j.New("custom", "~/literal input"))
			}
			first := invokeUntilCompleted(t, h, t.Context(), "user-1", name, args, j.New("callId", "observe-original"))
			if first.Has("error") || objectValue(objectValue(first.Get("next")).Get("effect")) == nil {
				t.Fatal("fixture did not observe copied definition", string(j.Encode(first)))
			}
			directory := filepath.Join(h.root, "playbooks/generate-clara-video")
			path, held := filepath.Join(directory, "tools.json"), filepath.Join(directory, ".held-tools.json")
			if manual {
				path, held = directory, filepath.Join(h.root, "playbooks/.held-run-source")
			}
			if err := os.Rename(path, held); err != nil {
				t.Fatal(err)
			}
			h.Close()
			replacement := New(h.root, h.appRoot, "user-1", effect)
			t.Cleanup(replacement.Close)
			if err := replacement.restoreObservations(t.Context()); err != nil {
				t.Fatal(err)
			}
			waiting := replacement.InvokeTool(t.Context(), "user-1", name, args, j.New("callId", "retained-admission"))
			frame := objectValue(waiting.Get("next"))
			if waiting.Get("error") == nil || frame == nil || frame.Get("effect") != nil {
				t.Fatal("unavailable definition admitted a replacement/default", string(j.Encode(waiting)))
			}
			if manual {
				paths := replacement.toolArgumentPaths(j.New("root", h.root, "home", "/fixture/home", "workspace", "/tmp", "playbooks", filepath.Join(h.root, "playbooks"), "tool", name, "value", args))
				if !paths.Has("error") {
					t.Fatal("private path preparation ignored unavailable original", string(j.Encode(paths)))
				}
			}
			if err := os.Rename(held, path); err != nil {
				t.Fatal(err)
			}
			recovered := invokeUntilCompleted(t, replacement, t.Context(), "user-1", name, nil, j.New("next", frame))
			prepared := objectValue(objectValue(recovered.Get("next")).Get("effect"))
			if recovered.Has("error") || prepared.Get("playbookId") != "generate-clara-video" {
				t.Fatal("original definition repair did not release same invocation", string(j.Encode(recovered)))
			}
			if manual && !j.DeepEqual(prepared.Get("inputs"), j.New("custom", "~/literal input")) {
				t.Fatal("retained named inputs were expanded during recovery", string(j.Encode(prepared)))
			}
		})
	}
}

func TestToolReceiptMirrorsCurrentDefinitionSourcesAfterOlderPreparedReply(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	var mirrored any
	h := New(root, app, "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" {
			mirrored = objectValue(args).Get("definitionSources")
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	older := wireObject(h.definitions.DefinitionSources())
	if _, err := h.definitions.DefinitionRequest(j.New("corePlaybookDir", filepath.Join(app, "data/playbooks"), "userPlaybookDir", filepath.Join(root, "playbooks"), "op", "copy", "args", []any{"generate-clara-video"})); err != nil {
		t.Fatal(err)
	}
	latest := wireObject(h.definitions.DefinitionSources())
	if j.DeepEqual(older, latest) {
		t.Fatal("fixture did not learn a new source")
	}
	input := j.New("callId", "newer-source", "toolInvocation", j.New("user", "user-1", "name", "list_playbooks"))
	h.retainToolReply(context.Background(), input, j.New("result", "Accepted result", "definitionSources", older))
	if !j.DeepEqual(mirrored, latest) {
		t.Fatalf("older prepared reply replaced current native observations: got %s, want %s", j.Encode(mirrored), j.Encode(latest))
	}
}

func TestToolRegistryKeepsCurrentDiscoveryCategoriesAndCompleteSchemas(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	ctx := j.New("agentRunner", true, "skills", []any{j.New("name", "fixture-skill", "description", "Fixture", "content", "Skill body")})
	reply := h.toolRegistry(j.New("op", "definitions", "user", "user-1", "context", ctx))
	if reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	definitions := map[string]*j.Object{}
	for _, value := range values(reply.Get("result")) {
		d := objectValue(value)
		definitions[stringValue(objectValue(d.Get("function")).Get("name"))] = d
	}
	catalog := h.toolRegistry(j.New("op", "catalog", "user", "user-1", "definitions", reply.Get("result")))
	if catalog.Has("error") {
		t.Fatal(string(j.Encode(catalog)))
	}
	categories := map[string]any{}
	for _, value := range values(catalog.Get("result")) {
		row := objectValue(value)
		categories[stringValue(row.Get("name"))] = row.Get("category")
	}
	for category, names := range map[string][]string{
		"Lighting":      {"control_lighting", "led_status", "led_set", "led_animations", "led_animation_save", "led_animation_play", "led_stop"},
		"Documentation": {"list_docs", "read_doc"},
		"Voice":         {"generate_speech", "speech_voices", "create_speech_clone_prompt"},
		"Media":         {"media_list", "media_get", "media_extract_frames", "media_stitch_videos", "media_update", "get_available_assets_tags"},
		"Automations":   {"automation_add", "automation_change", "automation_archive", "automation_query", "automation_history"},
	} {
		for _, name := range names {
			if definitions[name] == nil || categories[name] != category || strings.TrimSpace(stringValue(objectValue(definitions[name].Get("function")).Get("description"))) == "" {
				t.Fatal("tool lost discovery/category/description", name, categories[name])
			}
		}
	}
	for name, definition := range definitions {
		if !strings.HasPrefix(name, "automation_") {
			continue
		}
		for _, key := range toolProperties(definition).Keys() {
			if strings.TrimSpace(stringValue(objectValue(toolProperties(definition).Get(key)).Get("description"))) == "" {
				t.Fatal("automation parameter lacks guidance", name, key)
			}
		}
	}
	for _, name := range []string{"generate_image", "edit_image", "attach_image", "save_media", "read_url", "scratchpad_read", "list_playbooks", "run_playbook", "load_skill"} {
		if definitions[name] == nil {
			t.Fatal("current tool missing", name)
		}
	}
	count := 0
	for name, definition := range definitions {
		if !strings.HasPrefix(name, "cooking_") {
			continue
		}
		count++
		if categories[name] != "Cooking" {
			t.Fatal("cooking category changed", name)
		}
		for _, key := range toolProperties(definition).Keys() {
			if strings.TrimSpace(stringValue(objectValue(toolProperties(definition).Get(key)).Get("description"))) == "" {
				t.Fatal("cooking parameter lacks guidance", name, key)
			}
		}
	}
	if count != 13 || definitions["cooking_find_pairings"] == nil || definitions["cooking_dish_analysis"] == nil || definitions["cooking_morph"] == nil {
		t.Fatal("local cooking catalogue incomplete", count)
	}
	speech := definitions["generate_speech"]
	if !j.DeepEqual(objectValue(objectValue(speech.Get("function")).Get("parameters")).Get("required"), []any{"text"}) {
		t.Fatal("speech requirements changed")
	}
	properties := toolProperties(speech)
	for _, key := range properties.Keys() {
		text := stringValue(objectValue(properties.Get(key)).Get("description"))
		if len(text) <= 70 || !strings.Contains(text, "Required") && !strings.Contains(text, "Optional") {
			t.Fatal("speech argument guidance incomplete", key, text)
		}
	}
	for key, want := range map[string]string{"mode": "custom (default)", "voice": "Defaults to Vivian", "instructions": "clone rejects", "voice_description": "British"} {
		if !strings.Contains(stringValue(objectValue(properties.Get(key)).Get("description")), want) {
			t.Fatal("speech defaults or conditional guidance changed", key)
		}
	}
	for _, name := range []string{"speech_inputs", "transcribe_audio", "listen_to_speech"} {
		definition := definitions[name]
		if definition == nil {
			t.Fatal("recognition tool missing", name)
		}
		for _, key := range toolProperties(definition).Keys() {
			text := stringValue(objectValue(toolProperties(definition).Get(key)).Get("description"))
			if !strings.Contains(text, "Optional") && !strings.Contains(text, "Conditionally required") {
				t.Fatal("recognition argument guidance missing", name, key, text)
			}
		}
	}
	without := h.toolRegistry(j.New("op", "definitions", "user", "user-1"))
	for _, value := range values(without.Get("result")) {
		if objectValue(objectValue(value).Get("function")).Get("name") == "load_skill" {
			t.Fatal("skill tool advertised without skill context")
		}
	}
	loaded := invokeUntilCompleted(t, h, context.Background(), "user-1", "load_skill", j.New("name", "fixture-skill"), j.New("callId", "registry-skill", "skills", ctx.Get("skills")))
	if loaded.Has("error") || !strings.Contains(stringValue(loaded.Get("result")), "# Skill: fixture-skill") || !strings.Contains(stringValue(loaded.Get("result")), "Skill body") {
		t.Fatal("contextual skill content lost", string(j.Encode(loaded)))
	}
}

func TestToolRegistryIsolatesOneDamagedEditableImageDefinition(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	data, err := os.ReadFile(filepath.Join(h.appRoot, "data/playbooks/generate-clara-image/tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	definitions := objectValue(decoded)
	definitions.Del("generate_image")
	dir := filepath.Join(h.root, "playbooks/generate-clara-image")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tools.json"), j.Encode(definitions), 0600); err != nil {
		t.Fatal(err)
	}
	reply := h.toolRegistry(j.New("op", "definitions", "user", "user-1"))
	names := map[string]bool{}
	for _, value := range values(reply.Get("result")) {
		names[stringValue(objectValue(objectValue(value).Get("function")).Get("name"))] = true
	}
	if reply.Has("error") || names["generate_image"] || !names["edit_image"] || !names["read_doc"] {
		t.Fatal("damaged image schema disabled healthy tools", string(j.Encode(reply)))
	}
}
