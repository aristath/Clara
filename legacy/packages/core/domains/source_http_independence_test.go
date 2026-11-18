package domains

import (
	"bytes"
	"context"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateHTTPDocumentationReadSurvivesRootOutageAfterOwnerReplacement(t *testing.T) {
	root := filepath.Join(t.TempDir(), "application")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	original, err := storage.SnapshotDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	if err := os.Rename(root, root+"-offline"); err != nil {
		t.Fatal(err)
	}
	effect := func(_ context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("Unexpected effect %s", action)
		}
		return j.New("source", wireObject(original), "active", []any{}), nil
	}
	h := New(root, app, "user-1", effect)
	t.Cleanup(h.Close)
	q := j.New("domain", "tool", "op", "list_docs", "user", "user-1", "args", j.New())
	response := httptest.NewRecorder()
	h.Serve(response, httptest.NewRequest("POST", "/_clara/domains", bytes.NewReader(j.Encode(q))), "user-1", true)
	if response.Code != 200 {
		t.Fatalf("Independent documentation became unavailable after replacement: %d %s", response.Code, response.Body.String())
	}
	decoded, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	reply := objectValue(objectValue(decoded).Get("value"))
	if reply.Get("error") != nil || reply.Get("result") == nil {
		t.Fatal(response.Body.String())
	}
	// Retained identity still blocks all writes into missing or replacement data.
	write := h.privateCall(j.New("domain", "scratchpad", "op", "write", "user", "user-1", "path", "note", "content", "Do not initialize"))
	if write.Get("error") == nil {
		t.Fatalf("Unavailable original accepted a write: %s", j.Encode(write))
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatalf("Independent read recreated original storage: %v", err)
	}
	if err := os.Rename(root+"-offline", root); err != nil {
		t.Fatal(err)
	}
	repaired := finishDomain(h, j.New("domain", "scratchpad", "op", "write", "user", "user-1", "path", "note", "content", "Recovered", "callId", "restored-note"))
	if repaired.Get("error") != nil {
		t.Fatal(string(j.Encode(repaired)))
	}
	bytes, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/note"))
	if err != nil || string(bytes) != "Recovered" {
		t.Fatalf("Original did not recover: %q %v", bytes, err)
	}
}
