package domains

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMCPRegistryMatchesActualTypeScriptPresentation(t *testing.T) {
	data, err := os.ReadFile("testdata/mcp-presentation-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	capture := objectValue(fixture)
	app := t.TempDir()
	if err := os.MkdirAll(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/llm-strings.json"), j.Encode(j.New("strings", capture.Get("strings"))), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	for _, value := range values(capture.Get("names")) {
		row := objectValue(value)
		got := h.toolRegistry(j.New("op", "mcp-name", "serverName", row.Get("server"), "toolName", row.Get("tool"), "forceHash", row.Get("forceHash")))
		if got.Get("error") != nil || got.Get("result") != row.Get("expected") {
			t.Fatalf("Name %s: %s", j.Encode(row), j.Encode(got))
		}
	}
	for _, value := range values(capture.Get("captures")) {
		row := objectValue(value)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			before := string(j.Encode(row.Get("handles")))
			reply := h.toolRegistry(j.New("op", "mcp-bindings", "handles", row.Get("handles")))
			if reply.Get("error") != nil {
				t.Fatal(string(j.Encode(reply)))
			}
			got := []any{}
			for _, binding := range values(reply.Get("result")) {
				b := objectValue(binding)
				index := int(b.Get("handleIndex").(float64))
				got = append(got, b.Without("handleIndex").Merge(j.New("handle", values(row.Get("handles"))[index])))
			}
			actual, _ := j.Decode(j.Encode(got))
			if !j.DeepEqual(actual, row.Get("expected")) {
				t.Fatalf("got %s\nwant %s", j.Encode(actual), j.Encode(row.Get("expected")))
			}
			if string(j.Encode(row.Get("handles"))) != before {
				t.Fatal("MCP presentation mutated a live descriptor")
			}
		})
	}
	// Names/routing do not depend on localization or builtin registry availability.
	if err := os.Remove(filepath.Join(app, "data/llm-strings.json")); err != nil {
		t.Fatal(err)
	}
	handles := j.New("name", "demo", "tools", []any{j.New("name", "read")})
	reply := h.toolRegistry(j.New("op", "mcp-bindings", "handles", []any{handles}, "namesOnly", true))
	if reply.Get("error") != nil || len(values(reply.Get("result"))) != 1 {
		t.Fatal(string(j.Encode(reply)))
	}
	unavailable := h.toolRegistry(j.New("op", "mcp-bindings", "handles", []any{handles}))
	if unavailable.Get("error") == nil {
		t.Fatal("Unavailable localization became absent optional overrides")
	}
}
