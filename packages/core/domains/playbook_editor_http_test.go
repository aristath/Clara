package domains

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativePlaybookEditorCreatesRepairsAndDeletesCanonicalFiles(t *testing.T) {
	root, app := t.TempDir(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(app, "data/playbooks"), 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", nil)
	defer h.Close()
	call := func(method, path, body string, status int) any {
		t.Helper()
		w := nativePlaybookRequest(t, h, method, path, body, "user-1", false)
		if w.Code != status {
			t.Fatal(method, path, w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	call("POST", "/api/playbooks", "{", 400)
	call("POST", "/api/playbooks", `{"name":"Run"}`, 201)
	call("GET", "/api/playbooks/run", "", 200)
	call("DELETE", "/api/playbooks/run", "", 200)
	created := objectValue(call("POST", "/api/playbooks", `{"name":"Folder Playbook"}`, 201))
	if created.Get("id") != "folder-playbook" || created.Get("format") != "folder" || created.Has("playbookDir") || created.Get("cwd") != "@/playbooks/artifacts/{{playbook-id}}" {
		t.Fatal(created)
	}
	base := "/api/playbooks/folder-playbook"
	call("PUT", base+"/files/playbook.js", `{"content":"console.log('hello')\n"}`, 200)
	data, err := os.ReadFile(filepath.Join(root, "playbooks/folder-playbook/playbook.js"))
	if err != nil || string(data) != "console.log('hello')\n" {
		t.Fatal(string(data), err)
	}
	saved := objectValue(call("PUT", base+"/meta", `{"name":"Renamed","enabled":true}`, 200))
	if saved.Get("name") != "Renamed" || saved.Get("enabled") != true {
		t.Fatal(saved)
	}
	call("POST", base+"/files", `{"name":"notes.txt","content":"α🐾"}`, 201)
	call("POST", base+"/files", `{"name":"notes.txt"}`, 409)
	files := values(call("GET", base+"/files", "", 200))
	if len(files) < 3 || objectValue(files[0]).Get("name") != "playbook.json" || objectValue(files[1]).Get("name") != "playbook.js" {
		t.Fatal(files)
	}
	call("DELETE", base+"/files/playbook.js", "", 409)
	call("DELETE", base+"/files/notes.txt", "", 200)
	call("GET", base+"/files/notes.txt", "", 404)
	// Damaged definitions remain visible and editable alongside healthy ones.
	dir := filepath.Join(root, "playbooks/broken")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "playbook.js"), []byte("// repairable\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "playbook.json"), []byte(`{"runAs":"invalid"}`), 0600); err != nil {
		t.Fatal(err)
	}
	broken := objectValue(call("GET", "/api/playbooks/broken", "", 200))
	if broken.Get("invalid") != true {
		t.Fatal("Broken folder disappeared", broken)
	}
	call("PUT", "/api/playbooks/broken/files/playbook.json", `{"content":"{\"name\":\"Repaired\"}"}`, 200)
	repaired := objectValue(call("GET", "/api/playbooks/broken", "", 200))
	if repaired.Get("invalid") == true || repaired.Get("name") != "Repaired" {
		t.Fatal(repaired)
	}
	if lint := objectValue(call("GET", "/api/playbooks/broken/validate", "", 200)); lint.Get("ok") != true {
		t.Fatal(lint)
	}
	call("DELETE", base, "", 200)
	if _, err := os.Stat(filepath.Join(root, "playbooks/folder-playbook")); !os.IsNotExist(err) {
		t.Fatal("Deleted canonical folder remains", err)
	}
	call("GET", base, "", 404)
	if names, err := os.ReadDir(filepath.Join(root, "playbooks")); err != nil || len(names) != 1 || !strings.HasPrefix(names[0].Name(), "broken") {
		t.Fatal(names, err)
	}
}
