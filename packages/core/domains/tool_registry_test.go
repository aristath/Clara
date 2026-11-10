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
