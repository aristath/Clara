package workspacefiles

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func finishByteWrite(o *Owner, q Request) *j.Object {
	for {
		reply := o.ScratchpadStep(q, false)
		if plan := reply.Get("plan"); plan != nil && reply.Get("error") == nil {
			var before mutationState
			if err := json.Unmarshal(j.Encode(plan), &before); err != nil {
				panic(err)
			}
			q.Before = &before
			continue
		}
		return reply
	}
}

func TestByteWritesShareTheExistingAliasAndInodeQueue(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "target")
	if err := os.WriteFile(path, nil, 0640); err != nil {
		t.Fatal(err)
	}
	for name, link := range map[string]func(string, string) error{"symlink": os.Symlink, "hardlink": os.Link} {
		if err := link(path, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	o := &Owner{}
	var group sync.WaitGroup
	for i := range 40 {
		group.Go(func() {
			q := Request{Domain: "file-write", Op: "write", Path: filepath.Join(root, []string{"target", "symlink", "hardlink"}[i%3]), Invocation: string(rune('a' + i)), Content: "α🐶\n", Mode: "append"}
			if i%4 == 0 {
				// The same queue also coordinates an existing scratchpad caller.
				q.Domain, q.Root, q.Path = "scratchpad", root, "target"
			}
			if reply := finishByteWrite(o, q); reply.Get("error") != nil {
				t.Error(string(j.Encode(reply)))
			}
		})
	}
	group.Wait()
	if data, err := os.ReadFile(path); err != nil || string(data) != strings.Repeat("α🐶\n", 40) {
		t.Fatalf("bytes lost or repeated: %q %v", data, err)
	}
	before, _ := os.Stat(path)
	if reply := finishByteWrite(o, Request{Domain: "file-write", Op: "write", Path: filepath.Join(root, "symlink"), Invocation: "replace", Content: "new"}); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	after, _ := os.Stat(path)
	if !os.SameFile(before, after) || after.Mode().Perm() != 0640 {
		t.Fatal("overwrite replaced file identity or permissions")
	}
	if data, err := os.ReadFile(filepath.Join(root, "hardlink")); err != nil || string(data) != "new" {
		t.Fatalf("hardlink lost overwrite: %q %v", data, err)
	}
	if len(o.writes) != 0 || len(o.scratch) != 0 {
		t.Fatal("settled writes retained queue entries")
	}
}

func TestByteWriteRecoveryCompletesOnlyItsPreparedInodeAndPrefix(t *testing.T) {
	for _, mode := range []string{"append", "overwrite"} {
		for _, partial := range []bool{false, true} {
			t.Run(mode+map[bool]string{true: "-partial", false: "-complete"}[partial], func(t *testing.T) {
				path := filepath.Join(t.TempDir(), "target")
				if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
					t.Fatal(err)
				}
				q := Request{Domain: "file-write", Op: "write", Path: path, Invocation: "retained", Content: "α🐶", Mode: mode}
				o := &Owner{}
				plan := o.ScratchpadStep(q, false).Get("plan")
				if plan == nil {
					t.Fatal("write lacked a retained plan")
				}
				if err := json.Unmarshal(j.Encode(plan), &q.Before); err != nil {
					t.Fatal(err)
				}
				bytes := []byte(q.Content)
				if partial {
					bytes = bytes[:3]
				} // includes an interrupted UTF-8 scalar
				flags := os.O_WRONLY | os.O_TRUNC
				if mode == "append" {
					flags = os.O_WRONLY | os.O_APPEND
				}
				file, err := os.OpenFile(path, flags, 0600)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := file.Write(bytes); err != nil {
					file.Close()
					t.Fatal(err)
				}
				if err := file.Close(); err != nil {
					t.Fatal(err)
				}
				// Only the host-retained native plan survives owner replacement.
				o = &Owner{}
				q.Recovering = true
				o.RetainScratchpad(q)
				if reply := finishByteWrite(o, q); reply.Get("error") != nil {
					t.Fatal(string(j.Encode(reply)))
				}
				want := q.Content
				if mode == "append" {
					want = "original" + want
				}
				if data, err := os.ReadFile(path); err != nil || string(data) != want {
					t.Fatalf("recovery corrupted bytes %q %v", data, err)
				}
			})
		}
	}
}

func TestByteWritesKeepMissingParentsAndRejectRetargetedAuthorization(t *testing.T) {
	root := t.TempDir()
	o := &Owner{}
	missing := filepath.Join(root, "missing/file")
	if reply := finishByteWrite(o, Request{Domain: "file-write", Op: "write", Path: missing, Invocation: "missing", Content: "no"}); reply.Get("error") == nil {
		t.Fatal("write created missing parents")
	}
	if _, err := os.Stat(filepath.Dir(missing)); !os.IsNotExist(err) {
		t.Fatal("parent unexpectedly created", err)
	}
	path := filepath.Join(root, "target")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	checks := 0
	q := Request{Domain: "file-write", Op: "write", Path: path, Invocation: "authorization", Content: "forbidden", Authorize: func(string) error {
		checks++
		if checks == 2 {
			return errors.New("opened target is forbidden")
		}
		return nil
	}}
	if reply := finishByteWrite(o, q); reply.Get("error") != "opened target is forbidden" {
		t.Fatal(string(j.Encode(reply)))
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "keep" {
		t.Fatalf("authorization failure mutated bytes: %q %v", data, err)
	}
}

func TestByteWriteRecoveryWaitsForTheOriginalParent(t *testing.T) {
	root := t.TempDir()
	parent := filepath.Join(root, "original")
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(parent, "target")
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	q := Request{Domain: "file-write", Op: "write", Path: path, Invocation: "retained", Content: "+", Mode: "append"}
	o := &Owner{}
	plan := o.ScratchpadStep(q, false).Get("plan")
	if plan == nil {
		t.Fatal("missing plan")
	}
	if err := json.Unmarshal(j.Encode(plan), &q.Before); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(parent, parent+"-offline"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	q.Recovering = true
	reply := o.ScratchpadStep(q, false)
	if reply.Get("error") == nil || reply.Get("retryable") != true {
		t.Fatal("original write was discarded", string(j.Encode(reply)))
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "replacement" {
		t.Fatal("replacement was changed", string(data), err)
	}
	if err := os.RemoveAll(parent); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(parent+"-offline", parent); err != nil {
		t.Fatal(err)
	}
	if reply := finishByteWrite(o, q); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "keep+" {
		t.Fatalf("repaired write lost: %q %v", data, err)
	}
}
