package playbooks

import (
	"bytes"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
)

func TestDefinitionTextMatchesNodeUTF8(t *testing.T) {
	d, core := folderFixture(t, `{}`)
	path := filepath.Join(core, "prompt.md")
	for _, tc := range []struct {
		name string
		raw  []byte
		want string
	}{
		{"surrogate bytes", []byte{0xed, 0xa0, 0x80}, "���"},
		{"incomplete sequence", []byte{0xe2, 0x82}, "�"},
		{"invalid bytes", []byte{0xff, 0xff}, "��"},
		{"latin1", []byte{0xe9}, "�"},
		{"valid Unicode", []byte("βασιλικός 🌿 é \ufeff\x00\r\n"), "βασιλικός 🌿 é \ufeff\x00\r\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(path, tc.raw, 0644); err != nil {
				t.Fatal(err)
			}
			v, err := d.readFile("demo", "prompt.md")
			if err != nil || v.Get("content") != tc.want {
				t.Fatalf("read: %v, %v; want %q", v, err, tc.want)
			}
		})
	}
	for _, tc := range []struct{ input, want string }{
		{`"lone-high:\ud800"`, "lone-high:�"},
		{`"lone-low:\udfff"`, "lone-low:�"},
		{`"βασιλικός 🌿\r\n"`, "βασιλικός 🌿\r\n"},
	} {
		v, err := j.Decode([]byte(tc.input))
		if err != nil {
			t.Fatal(err)
		}
		if err := definitionWrite(path, v.(string)); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(raw, []byte(tc.want)) {
			t.Fatalf("write %s: %x, %v; want %x", tc.input, raw, err, tc.want)
		}
	}
}

func TestDefinitionJSONDecodesFileBeforeParsing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "playbook.json")
	for _, tc := range []struct{ raw, encoded string }{
		{"{\"name\":\"\xed\xa0\x80\"}", `{"name":"���"}`},
		{`{"name":"\ud800"}`, `{"name":"\ud800"}`},
	} {
		if err := os.WriteFile(path, []byte(tc.raw), 0644); err != nil {
			t.Fatal(err)
		}
		v, err := readDefinitionJSON(path)
		if err != nil || string(j.Encode(v)) != tc.encoded {
			t.Fatalf("read JSON: %s, %v; want %s", j.Encode(v), err, tc.encoded)
		}
	}
}

func folderFixture(t *testing.T, meta string) (definitions, string) {
	t.Helper()
	root := t.TempDir()
	d := definitions{filepath.Join(root, "core"), filepath.Join(root, "user")}
	dir := filepath.Join(d.core, "demo")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"playbook.js": "await run('prompt.md');\n", "prompt.md": "Remember basil.\n", "playbook.json": meta} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	return d, dir
}

func TestDefinitionFileListingMatchesNodeExtensions(t *testing.T) {
	d, core := folderFixture(t, `{}`)
	names := map[string]bool{
		".sh": false, ".md": false, ".py": false, ".mjs": false,
		".js": false, ".json": false, ".txt": false, ".MD": false,
		".hidden.md": true, "..md": true, ".md.txt": true, "notes.MD": true,
	}
	for name := range names {
		if err := os.WriteFile(filepath.Join(core, name), []byte("text"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	files, err := d.files("demo")
	if err != nil {
		t.Fatal(err)
	}
	listed := map[string]bool{}
	for _, file := range files {
		listed[text(object(file).Get("name"))] = true
	}
	for name, want := range names {
		if listed[name] != want {
			t.Errorf("%q listed = %v; want %v", name, listed[name], want)
		}
	}
}

func TestFolderDefinitionMetadata(t *testing.T) {
	for _, tc := range []struct {
		meta    string
		want    *Object
		failure string
	}{
		{`{"name":"Demo","runAs":"caller","verbatimInputs":["prompt","prompt"],"schedulePolicy":{"staleAfterSeconds":3900.9,"runWhen":"idle","priority":-2.7},"timeout":1800}`, j.New("name", "Demo", "runAs", "caller", "verbatimInputs", []any{"prompt"}, "schedulePolicy", j.New("staleAfterSeconds", 3900, "runWhen", "idle", "priority", -2)), ""},
		{`{"schedulePolicy":{"staleAfterSeconds":"nope","runWhen":"whenever"}}`, j.New("name", "demo", "enabled", false, "schedule", nil), ""},
		{`{ not json`, j.New("name", "demo", "enabled", false, "schedule", nil), ""},
		{`{"runAs":"user-1"}`, nil, "runAs"},
		{`{"verbatimInputs":null}`, nil, "verbatimInputs"},
	} {
		t.Run(tc.meta, func(t *testing.T) {
			_, dir := folderFixture(t, tc.meta)
			v, err := loadFolderDefinition(dir, "demo")
			if tc.failure != "" {
				if err == nil || !strings.Contains(err.Error(), tc.failure) {
					t.Fatalf("got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, key := range tc.want.Keys() {
				if string(j.Encode(v.Get(key))) != string(j.Encode(tc.want.Get(key))) {
					t.Fatalf("%s: %s != %s", key, j.Encode(v), j.Encode(tc.want))
				}
			}
		})
	}
}
func TestDefinitionCopyKeepsSupportFilesAndPermissions(t *testing.T) {
	d, core := folderFixture(t, `{"name":"Demo","custom":{"keep":true}}`)
	nested := filepath.Join(core, "assets")
	if err := os.Mkdir(nested, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "example.bin"), []byte{0, 1, 2}, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(core, "script.sh"), []byte("exit 0\n"), 0755); err != nil {
		t.Fatal(err)
	}
	user, err := d.userCopy("demo")
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(user, "script.sh"))
	if err != nil || info.Mode().Perm() != 0755 {
		t.Fatalf("executable mode: %v %v", info, err)
	}
	data, err := os.ReadFile(filepath.Join(user, "assets/example.bin"))
	if err != nil || string(data) != string([]byte{0, 1, 2}) {
		t.Fatalf("support file: %v %v", data, err)
	}
	if err := definitionWrite(filepath.Join(user, "prompt.md"), "Edited"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.userCopy("demo"); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(filepath.Join(user, "prompt.md"))
	if string(data) != "Edited" {
		t.Fatal("Repeated copy replaced an override")
	}
	data, _ = os.ReadFile(filepath.Join(core, "prompt.md"))
	if string(data) != "Remember basil.\n" {
		t.Fatal("Bundled content changed")
	}
}
func TestDefinitionCopyResolvesSymlinksFromRelativeRoot(t *testing.T) {
	d, core := folderFixture(t, `{}`)
	t.Chdir(filepath.Dir(d.core))
	d.core, d.user = "core", "user"
	links := map[string]string{"linked.md": "prompt.md", "missing.txt": "missing-target.txt"}
	for name, target := range links {
		if err := os.Symlink(target, filepath.Join(core, name)); err != nil {
			t.Fatal(err)
		}
	}
	user, err := d.userCopy("demo")
	if err != nil {
		t.Fatal(err)
	}
	for name, target := range links {
		got, err := os.Readlink(filepath.Join(user, name))
		if want := filepath.Join(core, target); err != nil || got != want {
			t.Fatalf("%s target: %q, %v; want %q", name, got, err, want)
		}
	}
	data, err := os.ReadFile(filepath.Join(user, "linked.md"))
	if err != nil || string(data) != "Remember basil.\n" {
		t.Fatalf("copied link: %q, %v", data, err)
	}
}

func TestDefinitionFailureDoesNotPublishOrUseRuntimeStorage(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Demo","custom":{"keep":true}}`)
	e := NewEngine()
	defer e.Close()
	request := func(op string, args ...any) *Object {
		return e.Execute(j.New("domain", "definitions", "op", op, "corePlaybookDir", d.core, "userPlaybookDir", d.user, "args", args))
	}
	result := request("updateMeta", "demo", j.New("timeout", -1))
	if result.Get("error") == nil {
		t.Fatal("Expected invalid timeout")
	}
	if _, err := os.Stat(d.user); !os.IsNotExist(err) {
		t.Fatalf("Rejected patch materialized an override: %v", err)
	}
	result = request("create", "new", "New")
	if result.Get("error") != nil {
		t.Fatal(j.Encode(result))
	}
	if len(e.owners) != 0 {
		t.Fatal("Definitions created a runtime storage owner")
	}
	result = request("delete", "new")
	if result.Get("value") != true {
		t.Fatal(j.Encode(result))
	}
	if _, err := os.Stat(filepath.Join(d.user, "new")); !os.IsNotExist(err) {
		t.Fatalf("Folder remains: %v", err)
	}
}
func TestDefinitionWriteFailurePreservesTarget(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "protected")
	if err := os.Mkdir(target, 0755); err != nil {
		t.Fatal(err)
	}
	if err := definitionWrite(target, "replacement"); err == nil {
		t.Fatal("Renamed a file over a directory")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || !entries[0].IsDir() {
		t.Fatal("Write failure damaged the target or left a temporary file")
	}
}

func TestFolderMetadataAcceptsNumericStrings(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Demo"}`)
	e := NewEngine()
	defer e.Close()
	result := e.Execute(j.New("domain", "definitions", "op", "updateMeta",
		"corePlaybookDir", d.core, "userPlaybookDir", d.user,
		"args", []any{"demo", j.New("timeout", "3", "schedulePolicy", j.New("staleAfterSeconds", "4.9", "priority", "-2.7"))}))
	if result.Get("error") != nil {
		t.Fatalf("Numeric strings were rejected: %s", j.Encode(result))
	}
	meta, err := d.readMeta("demo")
	if err != nil {
		t.Fatal(err)
	}
	if meta.Get("timeout") != float64(3) || object(meta.Get("schedulePolicy")).Get("staleAfterSeconds") != float64(4) || object(meta.Get("schedulePolicy")).Get("priority") != float64(-2) {
		t.Fatalf("Metadata was not normalized: %s", j.Encode(meta))
	}
}

func TestFolderCopyDoesNotBlockOnNamedPipes(t *testing.T) {
	d, core := folderFixture(t, `{"name":"Demo"}`)
	if err := syscall.Mkfifo(filepath.Join(core, "pipe"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := d.userCopy("demo"); err == nil {
		t.Fatal("Copied a named pipe as a regular file")
	}
	if _, err := os.Stat(filepath.Join(d.user, "demo")); !os.IsNotExist(err) {
		t.Fatal("An incomplete override was published")
	}
}

func TestFileDeletionPreservesDirectoriesAndUnlinksSymlinks(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Demo"}`)
	user, err := d.userCopy("demo")
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(user, "steps.md")
	if err := os.Mkdir(directory, 0755); err != nil {
		t.Fatal(err)
	}
	e := NewEngine()
	defer e.Close()
	remove := func(name string) *Object {
		return e.Execute(j.New("domain", "definitions", "op", "deleteFile",
			"corePlaybookDir", d.core, "userPlaybookDir", d.user, "args", []any{"demo", name}))
	}
	if result := remove("steps.md"); result.Get("error") == nil {
		t.Fatal("An empty directory was deleted through the file endpoint")
	}
	if info, err := os.Stat(directory); err != nil || !info.IsDir() {
		t.Fatalf("Directory was not preserved: %v", err)
	}
	if err := os.Symlink("prompt.md", filepath.Join(user, "linked.md")); err != nil {
		t.Fatal(err)
	}
	if result := remove("linked.md"); result.Get("error") != nil {
		t.Fatalf("Could not unlink a file symlink: %s", j.Encode(result))
	}
	if _, err := os.Lstat(filepath.Join(user, "linked.md")); !os.IsNotExist(err) {
		t.Fatalf("Symlink remains: %v", err)
	}
	if _, err := os.Stat(filepath.Join(user, "prompt.md")); err != nil {
		t.Fatal("Unlink removed the target file")
	}
}

func TestNewEngineIgnoresUnpublishedDefinitionFolders(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Demo"}`)
	for _, name := range []string{".new.tmp-create", ".demo.tmp-copy"} {
		dir := filepath.Join(d.user, name)
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte("// Interrupted before publication\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	e := NewEngine()
	defer e.Close()
	result := e.Execute(j.New("domain", "definitions", "op", "list",
		"corePlaybookDir", d.core, "userPlaybookDir", d.user))
	if result.Get("error") != nil {
		t.Fatalf("Discovery failed after restart: %s", j.Encode(result))
	}
	rows := array(result.Get("value"))
	if len(rows) != 1 || object(rows[0]).Get("id") != "demo" {
		t.Fatalf("Unpublished folders appeared as playbooks: %s", j.Encode(result))
	}
}

func TestConcurrentDefinitionPatchesPreserveEachField(t *testing.T) {
	d, _ := folderFixture(t, `{"name":"Demo","custom":{"keep":true}}`)
	e := NewEngine()
	defer e.Close()
	patches := j.New("description", "Description", "statePath", "state.json", "timeout", 3,
		"enabled", true, "cwd", "@/work", "runAs", "caller", "tags", []any{"cooking"})
	var pending sync.WaitGroup
	failures := make(chan string, len(patches.Keys()))
	for _, key := range patches.Keys() {
		pending.Add(1)
		go func() {
			defer pending.Done()
			result := e.Execute(j.New("domain", "definitions", "op", "updateMeta",
				"corePlaybookDir", d.core, "userPlaybookDir", d.user,
				"args", []any{"demo", j.New(key, patches.Get(key))}))
			if result.Get("error") != nil {
				failures <- string(j.Encode(result))
			}
		}()
	}
	pending.Wait()
	close(failures)
	for failure := range failures {
		t.Error(failure)
	}
	meta, err := d.readMeta("demo")
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range patches.Keys() {
		if string(j.Encode(meta.Get(key))) != string(j.Encode(patches.Get(key))) {
			t.Fatalf("Concurrent patch lost %s: %s", key, j.Encode(meta))
		}
	}
}

func TestDefinitionPublicationPreservesSymlinkAndCreationPermissions(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "real")
	alias := filepath.Join(root, "alias")
	if err := os.Mkdir(real, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, alias); err != nil {
		t.Fatal(err)
	}
	baseline := filepath.Join(root, "baseline")
	if err := os.WriteFile(baseline, []byte("baseline"), 0666); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(baseline)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(alias, "prompt.md")
	if err := os.Symlink(baseline, path); err != nil {
		t.Fatal(err)
	}
	if err := definitionWrite(path, "new prompt"); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != before.Mode().Perm() {
		t.Fatal(info, err)
	}
	value, err := os.ReadFile(path)
	if err != nil || string(value) != "new prompt" {
		t.Fatal(string(value), err)
	}
	value, err = os.ReadFile(baseline)
	if err != nil || string(value) != "baseline" {
		t.Fatal("followed destination symlink", string(value), err)
	}
}
