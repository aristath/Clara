package domains

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPrivateIdentityHTTPUsesRetainedRevisionAfterLostReply(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	call := func(input *j.Object) *j.Object {
		t.Helper()
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("POST", "/_clara/domains", bytes.NewReader(j.Encode(input))), "", true)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return value.(*j.Object).Get("value").(*j.Object)
	}
	input := j.New("domain", "identity", "op", "mutate", "action", "save", "target", "user", "content", "original", "expected", "0", "user", "user-1", "callId", "first")
	prepared := call(input)
	next, ok := prepared.Get("next").(*j.Object)
	if !ok {
		t.Fatalf("no prepared continuation: %s", j.Encode(prepared))
	}
	saved := call(next)
	if saved.Get("error") != nil {
		t.Fatal(string(j.Encode(saved)))
	}
	newer := input.Copy()
	newer.Set("content", "newer")
	newer.Set("expected", "1")
	newer.Set("callId", "newer")
	if reply := finishDomain(h, newer); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	h = New(root, root, "user-1", nil)
	next.Set("recovering", true)
	recovered := call(next)
	if recovered.Get("error") != nil || string(j.Encode(recovered.Get("result"))) != string(j.Encode(saved.Get("result"))) {
		t.Fatalf("lost revision result: %s", j.Encode(recovered))
	}
	read := call(j.New("domain", "identity", "op", "read", "target", "user", "user", "user-1"))
	if read.Get("result").(*j.Object).Get("content") != "newer" {
		t.Fatal("recovery overwrote newer identity")
	}
}

func TestIdentityBootstrapRetainsPendingPlanBeforeNewWrites(t *testing.T) {
	root := t.TempDir()
	old := New(root, root, "user-1", nil)
	input := j.New("domain", "identity", "op", "mutate", "action", "save", "target", "user", "content", "original", "expected", "0", "user", "user-1", "callId", "first")
	prepared := old.privateCall(input)
	next := prepared.Get("next").(*j.Object)
	h := New(root, root, "user-1", func(_ context.Context, _ string, _ string, _ any) (any, error) {
		return j.New("source", prepared.Get("source"), "active", []any{next}), nil
	})
	if err := h.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	later := input.Copy()
	later.Set("callId", "later")
	later.Set("content", "later")
	queued := make(chan *j.Object, 1)
	go func() { queued <- h.privateCall(later) }()
	select {
	case reply := <-queued:
		t.Fatalf("pending identity was bypassed: %s", j.Encode(reply))
	case <-time.After(20 * time.Millisecond):
	}
	next.Set("recovering", true)
	if reply := finishDomain(h, next); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	select {
	case reply := <-queued:
		if reply.Get("code") != "IDENTITY_CONFLICT" {
			t.Fatalf("stale draft did not conflict: %s", j.Encode(reply))
		}
	case <-time.After(time.Second):
		t.Fatal("pending identity never released its queue")
	}
}

func TestPrivateSeedUsesConfiguredApplicationSeedAndSoulOwnership(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "data/soul-seed.md"), []byte("configured seed"), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, root, "user-1", nil)
	reply := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "seed", "user", "clara", "callId", "seed", "seedPath", "/not-the-configured-seed"))
	if reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	read := h.privateCall(j.New("domain", "identity", "op", "read", "target", "soul", "user", "user-1"))
	if read.Get("result").(*j.Object).Get("content") != "configured seed" {
		t.Fatal(string(j.Encode(read)))
	}
}

func TestIdentityApplicationRetainsCapturedModuleOrdering(t *testing.T) {
	data, err := os.ReadFile("../../identity/testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	var captured *j.Object
	for _, value := range decoded.(*j.Object).Get("operations").([]any) {
		row := value.(*j.Object)
		if row.Get("name") != "saveSoulDefinition" {
			continue
		}
		expected, _ := row.Get("expected").(*j.Object).Get("value").(*j.Object)
		if expected != nil {
			captured = expected
			break
		}
	}
	if captured == nil {
		t.Fatal("missing captured module definition")
	}
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	reply := finishDomain(h, j.New("domain", "identity", "op", "mutate", "action", "save-definition", "definition", captured.Get("soulDefinition"), "expected", float64(0), "callId", "definition"))
	if reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	definition := reply.Get("result").(*j.Object).Get("soulDefinition").(*j.Object)
	expected := captured.Get("soulDefinition").(*j.Object).Get("modules").(*j.Object).Keys()
	if actual := definition.Get("modules").(*j.Object).Keys(); !reflect.DeepEqual(actual, expected) {
		t.Fatal("module order changed", actual, expected)
	}
	read := h.privateCall(j.New("domain", "identity", "op", "snapshot"))
	if actual := read.Get("result").(*j.Object).Get("soulDefinition").(*j.Object).Get("modules").(*j.Object).Keys(); !reflect.DeepEqual(actual, expected) {
		t.Fatal("snapshot module order changed", actual, expected)
	}
}
