package playbooks

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func definitionCheckpoint(t *testing.T, e *Engine) *Object {
	t.Helper()
	data, err := json.Marshal(e.DefinitionSources())
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	return object(value)
}

func TestCopiedDefinitionSourcesRetainMissingFilesAndCanonicalDeletes(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Demo"}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	call := func(owner *Engine, op string, args ...any) (any, error) {
		return owner.DefinitionRequest(j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", args))
	}
	if _, err := call(e, "copy", "demo"); err != nil {
		t.Fatal(err)
	}
	if _, err := call(e, "writeFile", "demo", "prompt.md", "Customized prompt"); err != nil {
		t.Fatal(err)
	}
	checkpoint := definitionCheckpoint(t, e)
	path := filepath.Join(d.user, "demo", "prompt.md")
	if err := os.Rename(path, path+".saved"); err != nil {
		t.Fatal(err)
	}
	replacement := NewEngine()
	t.Cleanup(replacement.Close)
	if err := replacement.ObserveDefinitionSources(checkpoint); err != nil {
		t.Fatal(err)
	}
	for _, owner := range []*Engine{e, replacement} {
		if _, err := call(owner, "readFile", "demo", "prompt.md"); err == nil {
			t.Fatal("a known copied file silently fell back to bundled content")
		}
	}
	// The same canonical writer can repair an unavailable file.
	if _, err := call(replacement, "writeFile", "demo", "prompt.md", "Repaired prompt"); err != nil {
		t.Fatal(err)
	}
	if _, err := call(replacement, "deleteFile", "demo", "prompt.md"); err != nil {
		t.Fatal(err)
	}
	afterDelete := NewEngine()
	t.Cleanup(afterDelete.Close)
	if err := afterDelete.ObserveDefinitionSources(definitionCheckpoint(t, replacement)); err != nil {
		t.Fatal(err)
	}
	value, err := call(afterDelete, "readFile", "demo", "prompt.md")
	if err != nil || object(value).Get("source") != "core" || object(value).Get("content") != "Remember basil.\n" {
		t.Fatalf("intentional file deletion must reveal the bundled file: %v, %v", value, err)
	}
	if _, err := call(afterDelete, "delete", "demo"); err != nil {
		t.Fatal(err)
	}
	value, err = call(afterDelete, "list")
	if err != nil || len(array(value)) != 1 || object(array(value)[0]).Get("name") != "Demo" {
		t.Fatalf("intentional override deletion must reveal the bundled folder: %v, %v", value, err)
	}
}

func TestCopiedDefinitionSourcesRejectFolderReplacementWithoutBlockingOtherFolders(t *testing.T) {
	d, _ := folderFixture(t, `{}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	call := func(op, id, name string) (any, error) {
		return e.DefinitionRequest(j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", []any{id, name}))
	}
	if _, err := call("copy", "demo", ""); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(d.user, "demo")
	if err := os.Rename(path, path+".saved"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := call("readFile", "demo", "prompt.md"); err == nil {
		t.Fatal("a replaced copied folder silently fell back to the bundle")
	}
	if err := os.MkdirAll(filepath.Join(d.core, "healthy"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.core, "healthy", "prompt.md"), []byte("Healthy work"), 0600); err != nil {
		t.Fatal(err)
	}
	value, err := call("readFile", "healthy", "prompt.md")
	if err != nil || object(value).Get("content") != "Healthy work" {
		t.Fatalf("unrelated healthy source was blocked: %v, %v", value, err)
	}
}

func TestCopiedDefinitionSourcesAllowIndependentFileRepair(t *testing.T) {
	d, _ := folderFixture(t, `{}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	call := func(op string, args ...any) (any, error) {
		return e.DefinitionRequest(j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", args))
	}
	if _, err := call("copy", "demo"); err != nil {
		t.Fatal(err)
	}
	if _, err := call("createFile", "demo", "other.md", "Other file"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"prompt.md", "other.md"} {
		path := filepath.Join(d.user, "demo", name)
		if err := os.Rename(path, path+".held"); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"prompt.md", "other.md"} {
		if _, err := call("writeFile", "demo", name, "Repaired"); err != nil {
			t.Fatalf("another missing file blocked repair of %s: %v", name, err)
		}
	}
}

func TestCopiedDefinitionListIsolatesUnavailableCopies(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Bundled demo"}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	call := func(op string, args ...any) (any, error) {
		return e.DefinitionRequest(j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", args))
	}
	if _, err := call("copy", "demo"); err != nil {
		t.Fatal(err)
	}
	if _, err := call("create", "healthy", "Healthy"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(d.user, "demo")
	if err := os.Rename(path, filepath.Join(d.user, ".held-demo")); err != nil {
		t.Fatal(err)
	}
	value, err := call("list")
	if err != nil {
		t.Fatalf("an unavailable copy blocked all healthy definitions: %v", err)
	}
	found := map[string]*Object{}
	for _, value := range array(value) {
		entry := object(value)
		found[text(entry.Get("id"))] = entry
	}
	if found["demo"] == nil || found["demo"].Get("invalid") != true || found["demo"].Get("source") != "user" {
		t.Fatalf("missing copy became a bundled default: %s", j.Encode(value))
	}
	if found["healthy"] == nil || found["healthy"].Get("name") != "Healthy" || found["healthy"].Get("invalid") == true {
		t.Fatalf("healthy playbook hidden by another copy: %s", j.Encode(value))
	}
	if err := os.Rename(filepath.Join(d.user, ".held-demo"), path); err != nil {
		t.Fatal(err)
	}
	if _, err := call("readFile", "demo", "prompt.md"); err != nil {
		t.Fatalf("restored source did not recover: %v", err)
	}
}

func TestCopiedDefinitionMetadataReadFailureIsNotDefaultMetadata(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires filesystem permission enforcement")
	}
	d, _ := folderFixture(t, `{"name":"Customized metadata"}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	call := func(op string, args ...any) (any, error) {
		return e.DefinitionRequest(j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", args))
	}
	if _, err := call("copy", "demo"); err != nil {
		t.Fatal(err)
	}
	if _, err := call("create", "healthy", "Healthy"); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(d.user, "demo", "playbook.json")
	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0600) })
	value, err := call("list")
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]*Object{}
	for _, value := range array(value) {
		entry := object(value)
		found[text(entry.Get("id"))] = entry
	}
	if found["demo"] == nil || found["demo"].Get("invalid") != true {
		t.Fatalf("unreadable known metadata became defaults: %s", j.Encode(value))
	}
	if found["healthy"] == nil || found["healthy"].Get("name") != "Healthy" || found["healthy"].Get("invalid") == true {
		t.Fatalf("healthy metadata was blocked: %s", j.Encode(value))
	}
}

func TestDefinitionHashRejectsDamagedDefinitionWithoutPanickingOrBlockingHealthyWork(t *testing.T) {
	e := NewEngine()
	t.Cleanup(e.Close)
	for _, id := range []any{"native-image-toolResult", nil, true} {
		reply := e.Execute(j.New("domain", "interpretation", "op", "hash", "args", []any{j.New("id", id, "name", "Fixture", "steps", []any{})}))
		if reply.Get("error") == nil {
			t.Fatal("Damaged definition was accepted", string(j.Encode(reply)))
		}
	}
	reply := e.Execute(j.New("domain", "interpretation", "op", "hash", "args", []any{j.New("id", "healthy", "name", "Fixture", "steps", []any{})}))
	if reply.Get("error") != nil || reply.Get("value") == nil {
		t.Fatal("Damaged definition blocked healthy hashing", string(j.Encode(reply)))
	}
}
