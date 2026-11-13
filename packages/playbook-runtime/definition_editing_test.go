package playbooks

import (
	"bytes"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDefinitionEditorRejectsUnsafeNamesAndInvalidPatchesBeforeCopy(t *testing.T) {
	d, core := folderFixture(t, `{"name":"Demo","custom":{"nested":[1,2]},"statePath":"keep-me","timeout":600}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	request := func(op string, args ...any) (any, error) {
		return e.DefinitionRequest(j.New("op", op, "corePlaybookDir", d.core, "userPlaybookDir", d.user, "args", append([]any{"demo"}, args...)))
	}
	originals := map[string][]byte{}
	for _, name := range []string{"playbook.js", "playbook.json", "prompt.md"} {
		data, err := os.ReadFile(filepath.Join(core, name))
		if err != nil {
			t.Fatal(err)
		}
		originals[name] = data
	}
	unchanged := func() {
		t.Helper()
		for name, want := range originals {
			data, err := os.ReadFile(filepath.Join(core, name))
			if err != nil || !bytes.Equal(data, want) {
				t.Fatal("Rejected edit changed bundled bytes", name, err)
			}
		}
		if _, err := os.Stat(filepath.Join(d.user, "demo")); !os.IsNotExist(err) {
			t.Fatal("Rejected edit published an override", err)
		}
	}
	for _, name := range []string{"../evil.sh", "../../etc/passwd.sh", "..", ".", "./evil.sh", "a/b.sh", `a\b.sh`, "/abs.sh", "sh", ".hidden.sh", "evil.sh\x00.txt", "foo.sh.", " space.sh", "name with spaces.sh", "mal.exe", "mal.bin", "mal"} {
		for _, op := range []string{"writeFile", "createFile", "deleteFile"} {
			if _, err := request(op, name, "x"); err == nil {
				t.Fatal("Unsafe name reached mutation", op, name)
			}
			unchanged()
		}
	}
	for _, name := range []string{"playbook.js", "playbook.json", "playbook.JS", "PLAYBOOK.JSON", "Playbook.Js"} {
		if _, err := request("deleteFile", name); err == nil {
			t.Fatal("Protected file deleted", name)
		}
		unchanged()
		if _, err := request("createFile", name, "{}"); err == nil {
			t.Fatal("Protected case-folded name overwritten", name)
		}
		unchanged()
	}
	for _, name := range []string{"playbook.json", "playbook.JSON"} {
		if _, err := request("writeFile", name, "{ broken"); err == nil {
			t.Fatal("Invalid JSON accepted", name)
		}
		unchanged()
	}
	for _, patch := range []*Object{j.New("tags", []any{1}), j.New("timeout", -5), j.New("timeout", math.Inf(1)), j.New("name", "   "), j.New("enabled", "yes"), j.New("runAs", "user-1")} {
		if _, err := request("updateMeta", patch); err == nil {
			t.Fatal("Invalid metadata was accepted", jsonText(patch))
		}
		unchanged()
	}
	if _, err := request("createFile", "prompt.md", "replacement"); err == nil {
		t.Fatal("Create collision overwrote bundled file")
	}
	unchanged()
	if _, err := request("readFile", "ghost.sh"); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatal("Missing source became an empty file", err)
	}
}

func TestDefinitionEditorCopiesCompleteSourcesAndPreservesUntouchedMetadata(t *testing.T) {
	d, core := folderFixture(t, `{"name":"Demo","enabled":false,"schedule":"0 9 * * *","statePath":"keep-me","timeout":600,"custom":{"nested":[1,2]}}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	request := func(op string, args ...any) any {
		t.Helper()
		value, err := e.DefinitionRequest(j.New("op", op, "corePlaybookDir", d.core, "userPlaybookDir", d.user, "args", append([]any{"demo"}, args...)))
		if err != nil {
			t.Fatal(op, err)
		}
		return value
	}
	originals := map[string][]byte{}
	for _, name := range []string{"playbook.js", "playbook.json", "prompt.md"} {
		data, err := os.ReadFile(filepath.Join(core, name))
		if err != nil {
			t.Fatal(err)
		}
		originals[name] = data
	}
	if object(request("readFile", "prompt.md")).Get("source") != "core" {
		t.Fatal("Initial read did not use bundled source")
	}
	request("writeFile", "playbook.js", "// edited\n")
	for _, name := range []string{"playbook.json", "prompt.md"} {
		data, err := os.ReadFile(filepath.Join(d.user, "demo", name))
		if err != nil || !bytes.Equal(data, originals[name]) {
			t.Fatal("Override omitted a supporting source", name, err)
		}
	}
	request("writeFile", "prompt.md", "second edit\n")
	request("copy")
	if data, err := os.ReadFile(filepath.Join(d.user, "demo/playbook.js")); err != nil || string(data) != "// edited\n" {
		t.Fatal("Later copy clobbered an earlier edit", err)
	}
	if value := object(request("readFile", "prompt.md")); value.Get("source") != "user" || value.Get("content") != "second edit\n" || value.Get("language") != "markdown" {
		t.Fatal(value)
	}
	for _, name := range []string{"a.sh", "b.md", "c.py", "d.mjs", "e.js", "f.json", "g.txt", "a..b.sh", "LOUD.SH"} {
		content := "x"
		if strings.HasSuffix(name, ".json") {
			content = "{}"
		}
		request("createFile", name, content)
	}
	files := array(request("files"))
	protected := map[string]bool{}
	for _, raw := range files {
		file := object(raw)
		protected[text(file.Get("name"))] = file.Get("protected") == true
	}
	if !protected["playbook.json"] || !protected["playbook.js"] || protected["prompt.md"] {
		t.Fatal("Protected file metadata changed", jsonText(files))
	}

	request("deleteFile", "prompt.md")
	if _, err := os.Stat(filepath.Join(d.user, "demo/prompt.md")); !os.IsNotExist(err) {
		t.Fatal("Deletion left the override source", err)
	}
	updated := object(request("updateMeta", j.New("enabled", true, "schedule", "17 */3 * * *", "timeout", 99, "runAs", "caller")))
	if updated.Get("enabled") != true || updated.Get("schedule") != "17 */3 * * *" || updated.Get("runAs") != "caller" || number(object(array(updated.Get("steps"))[0]).Get("timeout")) != 99 {
		t.Fatal("Execution metadata lost editor changes", jsonText(updated))
	}
	meta := object(request("readMeta"))
	if meta.Get("statePath") != "keep-me" || jsonText(meta.Get("custom")) != `{"nested":[1,2]}` {
		t.Fatal("Patch erased untouched metadata", jsonText(meta))
	}
	request("updateMeta", j.New("schedule", nil, "timeout", nil, "runAs", nil, "schedulePolicy", j.New()))
	meta = object(request("readMeta"))
	for _, key := range []string{"schedule", "timeout", "runAs", "schedulePolicy"} {
		if meta.Has(key) {
			t.Fatal("Explicit removal retained metadata", key)
		}
	}
	request("updateMeta", j.New("schedulePolicy", j.New("staleAfterSeconds", 120, "runWhen", "bogus", "priority", 3.9)))
	meta = object(request("readMeta"))
	if jsonText(meta.Get("schedulePolicy")) != `{"staleAfterSeconds":120,"priority":3}` {
		t.Fatal("Schedule metadata did not normalize", jsonText(meta))
	}
	for name, want := range originals {
		data, err := os.ReadFile(filepath.Join(core, name))
		if err != nil || !bytes.Equal(data, want) {
			t.Fatal("Successful editing changed bundled bytes", name, err)
		}
	}
	entries, err := os.ReadDir(d.user)
	if err != nil || len(entries) != 1 || entries[0].Name() != "demo" {
		t.Fatal("Copy left unpublished siblings", entries, err)
	}
	if request("delete") != true {
		t.Fatal("Override was not removed")
	}
	if object(request("readFile", "prompt.md")).Get("source") != "core" {
		t.Fatal("Removing override did not reveal bundled source")
	}
}

func TestDefinitionCreationAvoidsOccupiedPathsAndBrokenMetadataRemainsRepairable(t *testing.T) {
	d, core := folderFixture(t, `{"name":"Demo"}`)
	e := NewEngine()
	t.Cleanup(e.Close)
	request := func(op string, args ...any) (any, error) {
		return e.DefinitionRequest(j.New("op", op, "corePlaybookDir", d.core, "userPlaybookDir", d.user, "args", args))
	}
	for _, path := range []string{filepath.Join(d.user, "artifacts"), filepath.Join(d.user, "artifacts-3")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	occupied := filepath.Join(d.core, "artifacts-2")
	if err := os.WriteFile(occupied, []byte("Bundled file"), 0600); err != nil {
		t.Fatal(err)
	}
	value, err := request("create", "artifacts", "Artifacts")
	if err != nil || object(value).Get("id") != "artifacts-4" || object(value).Get("enabled") != false {
		t.Fatal(value, err)
	}
	if data, err := os.ReadFile(occupied); err != nil || string(data) != "Bundled file" {
		t.Fatal("Creation replaced an occupied path", err)
	}
	if err := os.WriteFile(filepath.Join(core, "playbook.json"), []byte("{ broken"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, op := range []string{"readMeta", "updateMeta"} {
		if _, err := request(op, "demo", j.New("enabled", true)); err == nil || !strings.Contains(err.Error(), "Files tab") {
			t.Fatal("Broken metadata was silently replaced", op, err)
		}
	}
	if _, err := os.Stat(filepath.Join(d.user, "demo")); !os.IsNotExist(err) {
		t.Fatal("Broken metadata created an override", err)
	}
	if _, err := request("writeFile", "demo", "playbook.json", `{"name":"Repaired"}`); err != nil {
		t.Fatal(err)
	}
	if value, err := request("readMeta", "demo"); err != nil || object(value).Get("name") != "Repaired" {
		t.Fatal(value, err)
	}
	d2, core2 := folderFixture(t, `{}`)
	if err := os.Remove(filepath.Join(core2, "playbook.json")); err != nil {
		t.Fatal(err)
	}
	if value, err := d2.readMeta("demo"); err != nil || len(value.Keys()) != 0 {
		t.Fatal("Absent optional metadata was rejected", value, err)
	}
}
