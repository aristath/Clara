package domains

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolRegistryMatchesCapturedTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/tool-registry-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	for i, value := range value.([]any) {
		fixture := objectValue(value)
		expected := arrayValue(fixture.Get("definitions"))
		var definitions []any
		if fixture.Get("raw") == true {
			for _, value := range expected {
				name := objectValue(value).Get("name")
				reply := h.toolRegistry(j.New("op", "definition", "name", name))
				if reply.Get("error") != nil {
					t.Fatalf("raw %s: %s", name, j.Encode(reply))
				}
				definitions = append(definitions, reply.Get("result"))
			}
		} else {
			reply := h.toolRegistry(j.New("op", "definitions", "context", fixture.Get("context"), "contextualOnly", fixture.Get("contextualOnly"), "localize", fixture.Get("localize"), "user", fixture.Get("user")))
			if reply.Get("error") != nil {
				t.Fatalf("variant %d: %s", i, j.Encode(reply))
			}
			definitions = arrayValue(reply.Get("result"))
		}
		if len(definitions) != len(expected) {
			t.Errorf("variant %d: got %d definitions, want %d", i, len(definitions), len(expected))
			continue
		}
		for k, definition := range definitions {
			want := objectValue(expected[k])
			name := objectValue(objectValue(definition).Get("function")).Get("name")
			canonical, err := j.Canonical(definition)
			if err != nil {
				t.Fatal(err)
			}
			if name != want.Get("name") || fmt.Sprintf("%x", sha256.Sum256([]byte(canonical))) != want.Get("sha256") {
				t.Errorf("variant %d tool %d: predecessor mismatch for %s (want %s): %s", i, k, name, want.Get("name"), j.Encode(definition))
			}
		}
	}
}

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

func TestLightingDefinitionsPreserveActualPredecessorNestedLocalization(t *testing.T) {
	data, err := os.ReadFile("testdata/lighting-schema-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	capture := objectValue(fixture)
	sourceApp, _ := filepath.Abs("../../..")
	app := t.TempDir()
	if err := os.MkdirAll(filepath.Join(app, "data/tools"), 0700); err != nil {
		t.Fatal(err)
	}
	registry, err := os.ReadFile(filepath.Join(sourceApp, "data/tools/registry.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/tools/registry.json"), registry, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/llm-strings.json"), j.Encode(j.New("strings", capture.Get("strings"))), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	for _, item := range values(capture.Get("definitions")) {
		row := objectValue(item)
		reply := h.toolRegistry(j.New("op", "definition", "name", row.Get("name")))
		if reply.Get("error") != nil || !j.DeepEqual(reply.Get("result"), row.Get("definition")) {
			t.Errorf("Nested localization differs for %s", row.Get("name"))
		}
	}
	if err := os.Remove(filepath.Join(app, "data/llm-strings.json")); err != nil {
		t.Fatal(err)
	}
	prepared := h.toolRegistry(j.New("op", "prepare", "name", "control_lighting", "args", j.New("animation", j.New("type", "heartbeat", "rate", "90"))))
	if prepared.Get("error") != nil || objectValue(objectValue(prepared.Get("result")).Get("animation")).Get("rate") != float64(90) {
		t.Fatal("Description outage blocked independent argument preparation", string(j.Encode(prepared)))
	}
	if missing := h.toolRegistry(j.New("op", "definition", "name", "control_lighting")); missing.Get("error") == nil {
		t.Fatal("Unavailable configured descriptions became frozen defaults")
	}

}

func TestToolCatalogOrderMatchesActualTypeScriptLocaleComparison(t *testing.T) {
	data, err := os.ReadFile("testdata/catalog-order-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	capture := objectValue(fixture)
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	reply := h.toolRegistry(j.New("op", "catalog", "definitions", capture.Get("definitions")))
	if reply.Get("error") != nil || !j.DeepEqual(reply.Get("result"), capture.Get("expected")) {
		t.Fatal("Catalog does not preserve predecessor locale ordering")
	}
}

func TestDiscoveryDefinitionsMatchActualTypeScript(t *testing.T) {
	data, err := os.ReadFile("testdata/discovery-definition-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	for i, value := range values(objectValue(fixture).Get("cases")) {
		capture := objectValue(value)
		reply := h.toolRegistry(j.New("op", "discovery-definitions", "groups", capture.Get("groups")))
		// Preserve property order too: model-facing schemas are compared by the
		// actual chat predecessor fixtures as serialized JSON.
		if reply.Get("error") != nil || string(j.Encode(reply.Get("result"))) != string(j.Encode(capture.Get("expected"))) {
			t.Errorf("discovery variant %d: %s", i, j.Encode(reply))
		}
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
