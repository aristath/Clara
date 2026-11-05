package workspacefiles

import (
	"context"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
)

func TestApplicationOwnerOrdersScratchpadAppendsThroughAliases(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "target"), nil, 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target", filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	owner := &Owner{}
	var group sync.WaitGroup
	for i := range 40 {
		name := []string{"target", "alias"}[i%2]
		group.Go(func() {
			_, err := owner.Call(Request{Domain: "scratchpad", Op: "write", Root: root, Path: name, Content: "αβ\n", Mode: "append"})
			if err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	data, err := os.ReadFile(filepath.Join(root, "target"))
	if err != nil || string(data) != strings.Repeat("αβ\n", 40) {
		t.Fatalf("append bytes lost or repeated: %q %v", data, err)
	}
	if len(owner.writes) != 0 {
		t.Fatal("completed writes retained in queue")
	}
	if _, err := os.Readlink(filepath.Join(root, "alias")); err != nil {
		t.Fatal("append replaced its link", err)
	}
}

func TestApplicationByteWritesPreserveAuthorizationCollisionAndLinks(t *testing.T) {
	root := t.TempDir()
	w := Workspace{Root: root, UserID: "user-1"}
	owner := &Owner{}
	if _, err := owner.Write(w, "notes.txt", []byte("first"), true); err != nil {
		t.Fatal(err)
	}
	if _, err := owner.Write(w, "notes.txt", []byte("collision"), true); err == nil {
		t.Fatal("create overwrote an existing file")
	}
	if err := os.Symlink("notes.txt", filepath.Join(root, "alias.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := owner.Write(w, "alias.txt", []byte("second"), false); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(root, "notes.txt")); err != nil || string(data) != "second" {
		t.Fatalf("overwrite did not follow authorized link: %q %v", data, err)
	}
	if _, err := os.Readlink(filepath.Join(root, "alias.txt")); err != nil {
		t.Fatal("overwrite replaced its link", err)
	}
	if _, err := owner.Write(w, "users/other/private.txt", []byte("forbidden"), true); err == nil {
		t.Fatal("cross-profile write accepted")
	}
	if _, err := os.Stat(filepath.Join(root, "users/other")); !os.IsNotExist(err) {
		t.Fatal("unauthorized write created parents", err)
	}
}

func TestApplicationScratchpadListingReturnsRecursiveRowsInLocaleOrder(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "a"), 0755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Z.txt", "a/inside.txt", "Á.txt", "_x.txt", "β.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0640); err != nil {
			t.Fatal(err)
		}
	}
	owner := &Owner{}
	rows, err := owner.ListScratchpad(Request{Root: root, Limit: float64(4)}, true)
	if err != nil {
		t.Fatal(err)
	}
	paths := []string{}
	for _, value := range rows {
		paths = append(paths, value.(*j.Object).Get("path").(string))
	}
	if !reflect.DeepEqual(paths, []string{"_x.txt", "a", "a/inside.txt", "Á.txt"}) {
		t.Fatal("recursive listing order or limit changed", paths)
	}
}

func TestFilesProtectSecurityRecordsGuardsAndPublicationStages(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	names := []string{"auth.json", "paired-devices.json", "users.json", "service-auth.json", "users.initialized", "security.initialized", ".write-security.tmp"}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(root, "shared", name), []byte("private record"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(root, "shared/.publish-security.tmp"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "shared/.publish-security.tmp/record.json"), []byte("private record"), 0600); err != nil {
		t.Fatal(err)
	}
	names = append(names, ".publish-security.tmp/record.json")
	if err := os.WriteFile(filepath.Join(root, "shared/settings.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, user := range []string{"user-1", "other"} {
		w := Workspace{root, user}
		owner := &Owner{}
		listing, err := owner.List(w, "shared")
		if err != nil || len(listing.Entries) != 1 || listing.Entries[0].Name != "settings.json" {
			t.Fatalf("security metadata exposed: %+v %v", listing, err)
		}
		for index, name := range names {
			path := "shared/" + name
			alias := fmt.Sprintf("alias-%d-%s", index, user)
			if err := os.Symlink(path, filepath.Join(root, alias)); err != nil {
				t.Fatal(err)
			}
			for _, path := range []string{path, alias} {
				for operation, run := range map[string]func() error{
					"read":    func() error { _, err := w.Read(path, nil); return err },
					"inspect": func() error { _, err := w.Inspect(path); return err },
					"stream": func() error {
						file, _, err := w.Open(context.Background(), path)
						if file != nil {
							_ = file.Close()
						}
						return err
					},
					"list":          func() error { _, err := owner.List(w, path); return err },
					"write":         func() error { _, err := owner.Write(w, path, []byte("changed"), false); return err },
					"create":        func() error { _, err := owner.Write(w, path, []byte("changed"), true); return err },
					"mkdir":         func() error { _, err := w.Directory(path + "/new"); return err },
					"delete":        func() error { _, err := w.Delete(path); return err },
					"rename-source": func() error { _, err := w.Rename(path, "moved"); return err },
					"rename-target": func() error { _, err := w.Rename("shared/settings.json", path); return err },
				} {
					err := run()
					if err == nil || !strings.Contains(err.Error(), "managed by Clara") && !(operation == "mkdir" && errors.Is(err, syscall.ENOTDIR)) {
						t.Fatalf("%s %s: %v", operation, path, err)
					}
				}
			}
		}
	}
	for _, name := range names {
		if data, err := os.ReadFile(filepath.Join(root, "shared", name)); err != nil || string(data) != "private record" {
			t.Fatalf("rejected operation changed %s: %q %v", name, data, err)
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "shared/settings.json")); err != nil || string(data) != "{}" {
		t.Fatalf("rename changed ordinary settings: %q %v", data, err)
	}
}
