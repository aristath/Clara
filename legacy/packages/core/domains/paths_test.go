package domains

import (
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPurePathPreparationDoesNotReadOrCreateUnavailableStorage(t *testing.T) {
	root := filepath.Join(t.TempDir(), "unavailable")
	h := New(root, root, "user-1", nil)
	reply := h.privateCall(j.New("domain", "paths", "op", "expandPath", "value", "@/files ~/notes", "home", "/home/user"))
	if reply.Get("error") != nil || reply.Get("result") != root+"/files /home/user/notes" {
		t.Fatal(string(j.Encode(reply)))
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("pure expansion created or accessed storage", err)
	}
	workspace := h.privateCall(j.New("domain", "paths", "op", "defaultWorkspace", "user", "Another User"))
	if workspace.Get("result") != filepath.Join(root, "users/another-user") {
		t.Fatal(string(j.Encode(workspace)))
	}
}
