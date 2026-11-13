package domains

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolPathPreparationPreservesMemoryAndGenerationEvidence(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	literal := "I wrote ~/notes, @/archive, PLAYBOOK_CWD and Playbook_CWD('old-notes')."
	base := j.New("root", h.root, "home", "/fixture/home", "workspace", "/fixture/workspace", "playbooks", filepath.Join(h.root, "playbooks"))
	for _, name := range []string{"mcp__songya__save_memory", "mcp__songya__save_entity", "mcp__songya__save_topic", "mcp__songya__save_story"} {
		args := j.New("account", literal, "metadata", j.New("retelling", literal))
		if reply := h.toolArgumentPaths(base.Copy().Merge(j.New("tool", name, "value", args))); reply.Has("error") || !j.DeepEqual(reply.Get("result"), args) {
			t.Fatal("memory evidence was path-expanded", name, string(j.Encode(reply)))
		}
	}
	if reply := h.toolArgumentPaths(base.Copy().Merge(j.New("tool", "read_file", "value", j.New("path", "@/archive")))); !j.DeepEqual(reply.Get("result"), j.New("path", filepath.Join(h.root, "archive"))) {
		t.Fatal("ordinary file expansion changed", string(j.Encode(reply)))
	}
	for _, name := range []string{"generate_image", "edit_image", "generate_video"} {
		args := j.New("prompt", literal, "negative_prompt", literal)
		if name == "edit_image" {
			args.Set("instruction", literal)
		}
		if reply := h.toolArgumentPaths(base.Copy().Merge(j.New("tool", name, "value", args))); reply.Has("error") || !j.DeepEqual(reply.Get("result"), args) {
			t.Fatal("generation evidence was path-expanded", name, string(j.Encode(reply)))
		}
	}
	for _, id := range []string{"generate-clara-image", "Generate an image", "generate-clara-video", "Generate a video", "generation-references", "identity-seeds"} {
		inputs := j.New("prompt", literal, "other", "@/archive")
		if id == "generation-references" {
			inputs.Set("entities", []any{literal, "@/dog"})
		}
		if id == "identity-seeds" {
			inputs.Set("person", "~/dog")
		}
		want := inputs.Copy().Merge(j.New("other", filepath.Join(h.root, "archive")))
		reply := h.toolArgumentPaths(base.Copy().Merge(j.New("tool", "run_playbook", "value", j.New("playbook_id", id, "inputs", inputs))))
		if reply.Has("error") || !j.DeepEqual(reply.Get("result"), j.New("playbook_id", id, "inputs", want)) {
			t.Fatal("bundled verbatim fields changed", id, string(j.Encode(reply)))
		}
	}
	unknown := j.New("playbook_id", "nonexistent", "inputs", j.New("prompt", "~/notes"))
	if reply := h.toolArgumentPaths(base.Copy().Merge(j.New("tool", "run_playbook", "value", unknown))); reply.Has("error") || !j.DeepEqual(reply.Get("result"), j.New("playbook_id", "nonexistent", "inputs", j.New("prompt", "/fixture/home/notes"))) {
		t.Fatal("unknown playbook lost ordinary path preparation", string(j.Encode(reply)))
	}
}

func TestToolPathResolverRoundTripRetainsItsOriginalVerbatimSelection(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	dir := filepath.Join(h.root, "playbooks/custom-fixture")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte("await finish('unused');"), 0600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "playbook.json")
	if err := os.WriteFile(path, j.Encode(j.New("name", "Custom fixture", "verbatimInputs", []any{"prompt"})), 0600); err != nil {
		t.Fatal(err)
	}
	q := j.New("root", h.root, "home", "/fixture/home", "workspace", "/fixture/workspace", "playbooks", filepath.Join(h.root, "playbooks"), "tool", "run_playbook", "value", j.New("playbook_id", "custom-fixture", "inputs", j.New("prompt", "~/literal scene", "destination", "Playbook_CWD('target')")), "resolver", true)
	first := h.toolArgumentPaths(q)
	if first.Get("cwd") != "target" || !j.DeepEqual(first.Get("verbatimInputs"), []any{"prompt"}) {
		t.Fatal("resolver lost metadata selection", string(j.Encode(first)))
	}
	if err := os.WriteFile(path, j.Encode(j.New("name", "Custom fixture", "verbatimInputs", []any{})), 0600); err != nil {
		t.Fatal(err)
	}
	q.Set("resolved", []any{"/fixture/chosen"})
	q.Set("verbatimInputs", first.Get("verbatimInputs"))
	q.Set("source", first.Get("source"))
	q.Set("definitionSources", first.Get("definitionSources"))
	reply := h.toolArgumentPaths(q)
	if reply.Has("error") || !j.DeepEqual(reply.Get("result"), j.New("playbook_id", "custom-fixture", "inputs", j.New("prompt", "~/literal scene", "destination", "/fixture/chosen"))) {
		t.Fatal("metadata edit changed already prepared arguments", string(j.Encode(reply)))
	}
}
