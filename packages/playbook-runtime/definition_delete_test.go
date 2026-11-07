package playbooks

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDefinitionDeleteRecoveryPreservesNewerFileAndClearsOnlyItsOldObservation(t *testing.T) {
	d, _ := folderFixture(t, `{}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	query := func(op string, args ...any) *Object {
		return j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", args)
	}
	if _, err := e.DefinitionRequest(query("copy", "demo")); err != nil {
		t.Fatal(err)
	}
	q := query("deleteFile", "demo", "prompt.md")
	prepared := e.DefinitionDeleteStep(q, nil, false)
	plan := object(prepared.Get("prepared"))
	if plan == nil || plan.Get("before") == nil {
		t.Fatal(string(j.Encode(prepared)))
	}
	checkpoint := definitionCheckpoint(t, e)
	path := filepath.Join(d.user, "demo", "prompt.md")
	original, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer original.Close()
	if published := e.DefinitionDeleteStep(q, plan, false); published.Get("error") != nil {
		t.Fatal(string(j.Encode(published)))
	}
	if err := os.WriteFile(path, []byte("Newer independent file"), 0600); err != nil {
		t.Fatal(err)
	}
	replacement := NewEngine()
	t.Cleanup(replacement.Close)
	if err := replacement.ObserveDefinitionSources(checkpoint); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if replay := replacement.DefinitionDeleteStep(q, plan, true); replay.Get("error") != nil {
			t.Fatal(string(j.Encode(replay)))
		}
	}
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	if _, err := replacement.ReadDefinitionFile(d.core, d.user, "demo", "prompt.md"); err == nil {
		t.Fatal("old deletion erased the newer file's source observation")
	}
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	file, err := replacement.ReadDefinitionFile(d.core, d.user, "demo", "prompt.md")
	if err != nil || file.Get("source") != "user" || file.Get("content") != "Newer independent file" {
		t.Fatalf("accepted deletion replay replaced newer content: %s, %v", j.Encode(file), err)
	}
}

func TestDefinitionDeleteUsesStorePathsWithoutWorkspacePagePolicy(t *testing.T) {
	d, _ := folderFixture(t, `{}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	for _, id := range []string{"users", "shared", "edge"} {
		q := j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", "create", "args", []any{id, id})
		if _, err := e.DefinitionRequest(q); err != nil {
			t.Fatal(err)
		}
		q.Set("op", "delete")
		first := e.DefinitionDeleteStep(q, nil, false)
		plan := object(first.Get("prepared"))
		if plan == nil {
			t.Fatal(string(j.Encode(first)))
		}
		last := e.DefinitionDeleteStep(q, plan, false)
		if last.Get("error") != nil || last.Get("value") != true {
			t.Fatalf("valid playbook id %s inherited workspace UI policy: %s", id, j.Encode(last))
		}
	}
}

func TestDefinitionDeleteResumesPartialRetiredCleanupWithoutDeletingRecreatedFolder(t *testing.T) {
	d, _ := folderFixture(t, `{}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	q := j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", "copy", "args", []any{"demo"})
	if _, err := e.DefinitionRequest(q); err != nil {
		t.Fatal(err)
	}
	q.Set("op", "delete")
	first := e.DefinitionDeleteStep(q, nil, false)
	plan := object(first.Get("prepared"))
	if plan == nil {
		t.Fatal(string(j.Encode(first)))
	}
	checkpoint := definitionCheckpoint(t, e)
	path := filepath.Join(d.user, "demo")
	retired := filepath.Join(d.user, text(plan.Get("retired")))
	if err := os.Rename(path, retired); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(retired, "playbook.js")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"playbook.js": "// Newer playbook", "playbook.json": `{"name":"Newer playbook"}`} {
		if err := os.WriteFile(filepath.Join(path, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	replacement := NewEngine()
	t.Cleanup(replacement.Close)
	if err := replacement.ObserveDefinitionSources(checkpoint); err != nil {
		t.Fatal(err)
	}
	if replay := replacement.DefinitionDeleteStep(q, plan, true); replay.Get("error") != nil || replay.Get("value") != true {
		t.Fatal(string(j.Encode(replay)))
	}
	if _, err := os.Stat(retired); !os.IsNotExist(err) {
		t.Fatal("retired partial cleanup was not completed", err)
	}
	entries, err := replacement.ListDefinitionEntries(d.core, d.user)
	if err != nil || len(entries) != 1 || object(entries[0]).Get("name") != "Newer playbook" {
		t.Fatalf("newer public folder was changed: %s, %v", j.Encode(entries), err)
	}
}

func TestDefinitionFileDeleteRecognizesLaterCanonicalParentReplacement(t *testing.T) {
	d, _ := folderFixture(t, `{}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	query := func(op string, args ...any) *Object {
		return j.New("corePlaybookDir", d.core, "userPlaybookDir", d.user, "op", op, "args", args)
	}
	if _, err := e.DefinitionRequest(query("copy", "demo")); err != nil {
		t.Fatal(err)
	}
	file := query("deleteFile", "demo", "prompt.md")
	plan := object(e.DefinitionDeleteStep(file, nil, false).Get("prepared"))
	if plan == nil {
		t.Fatal("missing file deletion plan")
	}
	if result := e.DefinitionDeleteStep(file, plan, false); result.Get("error") != nil {
		t.Fatal(string(j.Encode(result)))
	}
	folder := query("delete", "demo")
	folderPlan := object(e.DefinitionDeleteStep(folder, nil, false).Get("prepared"))
	if result := e.DefinitionDeleteStep(folder, folderPlan, false); result.Get("error") != nil {
		t.Fatal(string(j.Encode(result)))
	}
	if _, err := e.DefinitionRequest(query("copy", "demo")); err != nil {
		t.Fatal(err)
	}
	if _, err := e.DefinitionRequest(query("writeFile", "demo", "prompt.md", "Newer canonical parent")); err != nil {
		t.Fatal(err)
	}
	replacement := NewEngine()
	t.Cleanup(replacement.Close)
	if err := replacement.ObserveDefinitionSources(definitionCheckpoint(t, e)); err != nil {
		t.Fatal(err)
	}
	if result := replacement.DefinitionDeleteStep(file, plan, true); result.Get("error") != nil {
		t.Fatal(string(j.Encode(result)))
	}
	path := filepath.Join(d.user, "demo", "prompt.md")
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	if _, err := replacement.ReadDefinitionFile(d.core, d.user, "demo", "prompt.md"); err == nil {
		t.Fatal("old child deletion erased the replacement parent's source observations")
	}
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	value, err := replacement.ReadDefinitionFile(d.core, d.user, "demo", "prompt.md")
	if err != nil || value.Get("content") != "Newer canonical parent" {
		t.Fatalf("newer canonical folder changed: %s, %v", j.Encode(value), err)
	}
}
