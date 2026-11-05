package response

import (
	"os"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestTemplatesKeepModelsSeparateAndObserveDirectEditsAndDisabling(t *testing.T) {
	root := t.TempDir()
	first, err := ReadTemplate("org/qwen", root)
	if err != nil || first.Get("revision") != "missing" {
		t.Fatal(first, err)
	}
	saved, err := SaveTemplate("org/qwen", "first", true, "missing", root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := SaveTemplate("other", "different", true, "missing", root); err != nil {
		t.Fatal(err)
	}
	active, err := ActiveTemplates(root)
	if err != nil || !j.DeepEqual(active, New("org/qwen", "first", "other", "different")) {
		t.Fatal(active, err)
	}
	if _, err := SaveTemplate("org/qwen", "stale", true, "missing", root); err == nil {
		t.Fatal("stale initial revision overwrote template")
	}
	if err := os.WriteFile(saved.Get("path").(string), []byte("edited directly"), 0600); err != nil {
		t.Fatal(err)
	}
	active, err = ActiveTemplates(root)
	if err != nil || active.Get("org/qwen") != "edited directly" {
		t.Fatal(active, err)
	}
	if _, err := SaveTemplate("org/qwen", "stale", true, saved.Get("revision").(string), root); err == nil {
		t.Fatal("stale revision overwrote direct edit")
	}
	fresh, err := ReadTemplate("org/qwen", root)
	if err != nil {
		t.Fatal(err)
	}
	disabled, err := SaveTemplate("org/qwen", fresh.Get("template").(string), false, fresh.Get("revision").(string), root)
	if err != nil || disabled.Get("template") != "edited directly" {
		t.Fatal(disabled, err)
	}
	active, err = ActiveTemplates(root)
	if err != nil || !j.DeepEqual(active, New("other", "different")) {
		t.Fatal(active, err)
	}
	if _, err := SaveTemplate("org/qwen", disabled.Get("template").(string), true, disabled.Get("revision").(string), root); err != nil {
		t.Fatal(err)
	}
	active, err = ActiveTemplates(root)
	if err != nil || active.Get("org/qwen") != "edited directly" {
		t.Fatal(active, err)
	}
}
