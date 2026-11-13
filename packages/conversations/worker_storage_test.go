package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkerStorageUsesMetadataAcrossArchiveAndRepairsOriginalFile(t *testing.T) {
	for _, id := range []string{"system_worker_named", "delegated-without-prefix"} {
		root := t.TempDir()
		chat := testChat()
		meta := obj(chat.Get("metadata"))
		meta.Set("id", id)
		obj(arr(chat.Get("messages"))[0]).Set("session_id", id)
		if _, err := Write(root, chat, true, "", ""); err != nil {
			t.Fatal(err)
		}
		ordinary := filepath.Join(root, id+".md")
		if path, err := Path(root, id); err != nil || path != ordinary {
			t.Fatal("name alone classified ordinary chat as worker", path, err)
		}
		meta.Set("meta", New("system", New("kind", "worker", "jobId", "branch", "ownerUserId", "user-1", "parentSessionId", "parent"), "listening_mode", "disabled"))
		for _, archived := range []any{float64(123), nil} {
			row, err := Read(root, id)
			if err != nil {
				t.Fatal(err)
			}
			current := obj(row.Get("chat"))
			obj(current.Get("metadata")).Set("meta", meta.Get("meta"))
			obj(current.Get("metadata")).Set("archived_at", archived)
			if _, err := Write(root, current, false, "", str(row.Get("fingerprint"))); err != nil {
				t.Fatal(err)
			}
			expected := filepath.Join(root, "workers", id+".md")
			path, err := Path(root, id)
			if err != nil || path != expected {
				t.Fatal("archive changed worker location", path, err)
			}
			reopened, err := Read(root, id)
			if err != nil || !worker(obj(obj(reopened.Get("chat")).Get("metadata")).Ensure("meta")) || !j.DeepEqual(obj(reopened.Get("chat")).Get("messages"), chat.Get("messages")) {
				t.Fatal("reopen lost worker metadata/history", err)
			}
			for _, folder := range []string{"", "archived"} {
				displaced := filepath.Join(root, folder, id+".md")
				if err := os.MkdirAll(filepath.Dir(displaced), 0700); err != nil {
					t.Fatal(err)
				}
				before, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				bytes, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(path, displaced); err != nil {
					t.Fatal(err)
				}
				if err := Place(root, obj(obj(reopened.Get("chat")).Get("metadata"))); err != nil {
					t.Fatal(err)
				}
				after, err := os.Stat(path)
				if err != nil {
					t.Fatal(err)
				}
				repaired, err := os.ReadFile(path)
				if err != nil || !os.SameFile(before, after) || string(repaired) != string(bytes) {
					t.Fatal("worker placement rewrote original file", err)
				}
				if _, err := os.Stat(displaced); !os.IsNotExist(err) {
					t.Fatal("misplaced worker remained", err)
				}
			}
		}
	}
}
