package domains

import (
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestGenerationExposesFourChoicesAndLeavesEditingUnchanged(t *testing.T) {
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	reply := h.toolRegistry(j.New("op", "definition", "name", "generate_image"))
	if reply.Get("error") != nil {
		t.Fatal(reply)
	}
	definition := objectValue(reply.Get("result"))
	properties := toolProperties(definition)
	if got := strings.Join(properties.Keys(), ","); got != "prompt,entities,presets,orientation" {
		t.Fatal(got)
	}
	choices := arrayValue(objectValue(properties.Get("orientation")).Get("enum"))
	if len(choices) != 3 || choices[0] != "landscape" || choices[1] != "portrait" || choices[2] != "square" {
		t.Fatal(choices)
	}
	for _, name := range properties.Keys() {
		if stringValue(objectValue(properties.Get(name)).Get("description")) == "" {
			t.Fatal(name + " has no description")
		}
	}
	reply = h.toolRegistry(j.New("op", "definition", "name", "edit_image"))
	if reply.Get("error") != nil {
		t.Fatal(reply)
	}
	edit := objectValue(reply.Get("result"))
	editProperties := toolProperties(edit)
	if len(editProperties.Keys()) != 15 || !editProperties.Has("model") || !editProperties.Has("width") || !editProperties.Has("height") || editProperties.Has("orientation") {
		t.Fatal(editProperties)
	}
}
