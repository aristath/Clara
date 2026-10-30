package workspacefiles

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func put(t *testing.T, root, path, text string) string {
	t.Helper()
	absolute := filepath.Join(root, path)
	if err := os.MkdirAll(filepath.Dir(absolute), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(absolute, []byte(text), 0644); err != nil {
		t.Fatal(err)
	}
	return absolute
}
func link(t *testing.T, to, path string) {
	t.Helper()
	if err := os.Symlink(to, path); err != nil {
		t.Fatal(err)
	}
}
func TestRejectedWritesHaveNoSideEffects(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	secret := put(t, root, "users/user-2/secret.txt", "private")
	put(t, root, "users/user-1/identity/soul/000001.md", "identity")
	link(t, filepath.Dir(secret), filepath.Join(root, "alias"))
	link(t, filepath.Join(root, "users/user-1/identity"), filepath.Join(root, "identity"))
	for _, path := range []string{"users/user-2/new/deep.txt", "alias/new/deep.txt", "identity/new/deep.txt", "edge/new/deep.txt"} {
		for _, op := range []string{"mkdir", "prepare-write", "publish"} {
			_, err := Run(Request{Op: op, Root: root, UserID: "user-1", Path: path, StagedPath: secret})
			if err == nil || !strings.Contains(err.Error(), "managed by Clara") {
				t.Fatalf("%s %s: %v", op, path, err)
			}
		}
	}
	if _, err := os.Stat(filepath.Join(root, "users/user-2/new")); !os.IsNotExist(err) {
		t.Fatalf("rejected write created parents: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "users/user-1/identity/new")); !os.IsNotExist(err) {
		t.Fatalf("identity history changed: %v", err)
	}
	for _, path := range []string{"users", "users/user-1", "users/user-1/identity"} {
		if _, err := w.Delete(path); err == nil {
			t.Fatalf("deleted protected root %s", path)
		}
	}
	bytes, err := os.ReadFile(secret)
	if err != nil || string(bytes) != "private" {
		t.Fatalf("secret changed: %q %v", bytes, err)
	}
}
func TestMissingAndRepairedPathsRemainUsable(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	link(t, filepath.Join(root, "missing.txt"), filepath.Join(root, "dangling.txt"))
	if _, err := w.PrepareWrite("dangling.txt"); !errors.Is(err, syscall.ENOENT) {
		t.Fatalf("dangling destination: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "missing.txt")); !os.IsNotExist(err) {
		t.Fatalf("created a dangling target: %v", err)
	}
	if _, err := w.Read("repaired.txt", nil); !errors.Is(err, syscall.ENOENT) {
		t.Fatal(err)
	}
	put(t, root, "repaired.txt", "available again")
	read, err := w.Read("repaired.txt", nil)
	if err != nil || read.Content != "available again" {
		t.Fatalf("repair not observed: %+v %v", read, err)
	}
	put(t, root, "missing.txt", "repaired symlink")
	read, err = w.Read("dangling.txt", nil)
	if err != nil || read.Content != "repaired symlink" {
		t.Fatalf("repaired link not observed: %+v %v", read, err)
	}
}
func TestPublicationRetriesAndCollisions(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	staged := put(t, root, "edge/uploads/first.part", "first")
	digest := sha256.Sum256([]byte("first"))
	sha := hex.EncodeToString(digest[:])
	for range 2 {
		if _, err := w.Publish("notes/upload.txt", staged, false, sha); err != nil {
			t.Fatal(err)
		}
	}
	replacement := put(t, root, "edge/uploads/second.part", "second")
	if _, err := w.Publish("notes/upload.txt", replacement, false, "different"); err == nil {
		t.Fatal("overwrote an existing upload")
	}
	if _, err := w.Publish("notes/upload.txt", replacement, true, ""); err != nil {
		t.Fatal(err)
	}
	read, err := w.Read("notes/upload.txt", nil)
	if err != nil || read.Content != "second" {
		t.Fatalf("replacement failed: %+v %v", read, err)
	}
	if _, err = w.PublishStream("notes/upload.txt", staged); !errors.Is(err, syscall.EEXIST) {
		t.Fatalf("stream create collision: %v", err)
	}
	if _, err = os.Stat(staged); err != nil {
		t.Fatal("publication removed its source:", err)
	}
	entries, err := os.ReadDir(filepath.Join(root, "notes"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("temporary publication artifacts: %v %v", entries, err)
	}
}
func TestReadBoundariesAndIdentityMetadata(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	path := put(t, root, "users/user-1/identity/soul/000001.md", "αβ")
	at := time.Date(2026, 10, 30, 12, 34, 56, 789123456, time.UTC)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	read, err := w.Read("users/user-1/identity/soul/000001.md", "3")
	if err != nil {
		t.Fatal(err)
	}
	if read.Content != "α�" || !read.Truncated || !read.ReadOnly || read.UpdatedAt != "2026-10-30T12:34:56.789Z" {
		t.Fatalf("incorrect read boundary or metadata: %+v", read)
	}
	if _, err = w.PrepareWrite("users/user-1/identity/soul/000001.md"); err == nil {
		t.Fatal("identity revision was writable")
	}
}
func TestRequestsReturnErrnoAndContinue(t *testing.T) {
	root := t.TempDir()
	request := func(id int, op, path string) map[string]any {
		t.Helper()
		input, err := json.Marshal(map[string]any{"id": id, "request": Request{Op: op, Root: root, UserID: "user-1", Path: path}})
		if err != nil {
			t.Fatal(err)
		}
		var response map[string]any
		if err = json.Unmarshal(Handle(input), &response); err != nil {
			t.Fatal(err)
		}
		if response["id"] != float64(id) {
			t.Fatal("lost request identity:", response)
		}
		return response["reply"].(map[string]any)
	}
	if response := request(1, "read", "missing.txt"); response["errno"] != -float64(syscall.ENOENT) {
		t.Fatal(response)
	}
	put(t, root, "missing.txt", "repaired")
	if response := request(2, "read", "missing.txt"); response["error"] != nil {
		t.Fatal(response)
	}
	if response := request(3, "delete", ""); response["error"] != "Cannot delete the workspace root" {
		t.Fatal(response)
	}
}

func TestStreamPublicationRecoversOnlyItsOwnHardLink(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	staged := put(t, root, "upload.part", "complete")
	other := put(t, root, "other.part", "complete")
	for range 2 {
		if _, err := w.PublishStream("upload.txt", staged); err != nil {
			t.Fatal("could not recover publication:", err)
		}
	}
	if _, err := w.PublishStream("upload.txt", other); !errors.Is(err, syscall.EEXIST) {
		t.Fatal("accepted a different upload with matching content:", err)
	}
	link(t, staged, filepath.Join(root, "alias.txt"))
	if _, err := w.PublishStream("alias.txt", staged); !errors.Is(err, syscall.EEXIST) {
		t.Fatal("accepted a pre-existing symlink as our publication:", err)
	}
}

func TestModificationTimeRoundsLikeNode(t *testing.T) {
	root := t.TempDir()
	path := put(t, root, "note.txt", "text")
	cases := []struct {
		at       time.Time
		expected string
	}{
		{time.Unix(1793361600, 499000), "2026-10-30T12:00:00.000Z"},
		{time.Unix(1793361600, 501000), "2026-10-30T12:00:00.001Z"},
		{time.Unix(1793361600, 999600000), "2026-10-30T12:00:01.000Z"},
		{time.Unix(-1, 999500000), "1970-01-01T00:00:00.000Z"},
	}
	for _, tc := range cases {
		if err := os.Chtimes(path, tc.at, tc.at); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := timestamp(info); got != tc.expected {
			t.Fatalf("%v: got %s; want %s", tc.at, got, tc.expected)
		}
	}
}

func TestDirectoryCollisionMatchesNode(t *testing.T) {
	root := t.TempDir()
	w := Workspace{root, "user-1"}
	path := put(t, root, "file.txt", "original")
	if _, err := w.Directory("file.txt"); !errors.Is(err, syscall.EEXIST) {
		t.Fatalf("file collision: %v", err)
	}
	if _, err := w.Directory("file.txt/child"); !errors.Is(err, syscall.ENOTDIR) {
		t.Fatalf("non-directory ancestor: %v", err)
	}
	if _, err := w.Directory("existing"); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Directory("existing"); err != nil {
		t.Fatal("existing directory must stay reusable:", err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "original" {
		t.Fatalf("file changed: %q %v", data, err)
	}
}
