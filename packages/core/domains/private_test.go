package domains

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSettingsContinuationRecoversPublicationReplyAcrossOwnerReplacement(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	prepared := h.privateCall(j.New("domain", "settings", "op", "save-device", "user", "user-1", "callId", "chosen", "value", j.New("defaultModel", "chosen")))
	next, ok := prepared.Get("next").(*j.Object)
	if !ok || prepared.Get("error") != nil {
		t.Fatalf("missing prepared continuation: %s", j.Encode(prepared))
	}
	path := filepath.Join(root, "shared/settings.json")
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("preparation published before caller retained its plan", err)
	}
	published := h.privateCall(next)
	if published.Get("error") != nil {
		t.Fatal(published.Get("error"))
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// The caller retained next before dispatch; its reply can be lost along with
	// the old owner. The replacement confirms the same canonical publication.
	h = New(root, root, "user-1", nil)
	recovered := h.privateCall(next)
	if recovered.Get("error") != nil || !reflect.DeepEqual(published.Get("result"), recovered.Get("result")) {
		t.Fatalf("lost publication result: %s", j.Encode(recovered))
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) || before.ModTime() != after.ModTime() {
		t.Fatal("recovery rewrote the file", err)
	}
	if reply := h.setting("user-1", "save-device", j.New("defaultModel", "newer")); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	late := h.privateCall(next)
	if late.Get("error") == nil || late.Get("next") != nil {
		t.Fatal("old publication overwrote newer settings", string(j.Encode(late)))
	}
	data, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(data), `"defaultModel": "newer"`) {
		t.Fatalf("newer settings lost: %s %v", data, err)
	}
}

func TestPublicSettingsRestoreKnownObservationsBeforeReadingAfterRestart(t *testing.T) {
	root := t.TempDir()
	old := New(root, root, "user-1", nil)
	if reply := old.setting("user-1", "save-device", j.New("defaultModel", "known")); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	seen := old.privateCall(j.New("domain", "settings", "op", "load-device", "user", "user-1"))
	if err := os.Remove(filepath.Join(root, "shared/settings.json")); err != nil {
		t.Fatal(err)
	}
	var attempts int
	h := New(root, root, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" || user != "user-1" {
			t.Fatal("unexpected bootstrap callback", action, user)
		}
		if args != nil {
			return nil, nil
		}
		attempts++
		if attempts == 1 {
			return nil, errors.New("temporarily unavailable")
		}
		return j.New("source", seen.Get("source"), "observation", seen.Get("observation")), nil
	})
	for _, status := range []int{503, 500} {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("GET", "/api/settings", nil), "user-1", false)
		if w.Code != status {
			t.Fatal("known missing configuration became defaults", w.Code, w.Body.String())
		}
	}
	if attempts != 2 {
		t.Fatal("failed observation transfer was not retried")
	}
	if _, err := os.Stat(filepath.Join(root, "shared/settings.json")); !os.IsNotExist(err) {
		t.Fatal("bootstrap created a record", err)
	}
}

func TestPublicAdmissionDoesNotBlockPrivateStartupQueries(t *testing.T) {
	root := t.TempDir()
	entered, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	h := New(root, root, "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "domainObservations" {
			t.Errorf("unexpected callback %s", action)
		}
		if args != nil {
			return nil, nil
		}
		close(entered)
		<-release
		return nil, nil
	})
	completed := make(chan struct{})
	go func() {
		defer close(completed)
		h.Serve(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/settings", nil), "user-1", false)
	}()
	<-entered
	private := make(chan *j.Object, 1)
	go func() { private <- h.privateCall(j.New("domain", "settings", "op", "load-device", "user", "user-1")) }()
	select {
	case reply := <-private:
		if reply.Get("error") != nil {
			t.Fatal(reply.Get("error"))
		}
	case <-time.After(time.Second):
		t.Fatal("private startup read waited for public observation callback")
	}
	// release is deferred so a failed assertion also lets the public handler exit.
	t.Cleanup(func() { <-completed })
}

func TestOpaqueSettingsObservationSurvivesReplacementAndKeepsMissingRecordUnavailable(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	if reply := h.setting("user-1", "save-device", j.New("defaultModel", "known")); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	read := h.privateCall(j.New("domain", "settings", "op", "load-device", "user", "user-1"))
	if read.Get("error") != nil {
		t.Fatal(read.Get("error"))
	}
	path := filepath.Join(root, "shared/settings.json")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	h = New(root, root, "user-1", nil)
	reply := h.privateCall(j.New("domain", "settings", "op", "load-device", "user", "user-1", "observation", read.Get("observation")))
	if !strings.Contains(stringValue(reply.Get("error")), "unavailable") {
		t.Fatal("known missing configuration became defaults", string(j.Encode(reply)))
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("read recreated missing configuration", err)
	}
}

func TestSettingsContinuationWaitsForOriginalDirectoryInsteadOfWritingReplacement(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "root")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	h := New(root, root, "user-1", nil)
	prepared := h.privateCall(j.New("domain", "settings", "op", "save-device", "user", "user-1", "callId", "intended", "value", j.New("defaultModel", "intended")))
	next := prepared.Get("next").(*j.Object)
	original := filepath.Join(parent, "original")
	if err := os.Rename(root, original); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(root, "shared/settings.json")
	if err := os.WriteFile(foreign, []byte(`{"defaultModel":"foreign"}`), 0600); err != nil {
		t.Fatal(err)
	}
	h = New(root, root, "user-1", nil)
	reply := h.privateCall(next)
	if reply.Get("next") == nil || reply.Get("retryable") != true {
		t.Fatal("unavailable original work was discarded", string(j.Encode(reply)))
	}
	if data, err := os.ReadFile(foreign); err != nil || string(data) != `{"defaultModel":"foreign"}` {
		t.Fatalf("foreign tree changed: %s %v", data, err)
	}
	if err := os.Rename(root, filepath.Join(parent, "foreign")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(original, root); err != nil {
		t.Fatal(err)
	}
	if reply := h.privateCall(next); reply.Get("error") != nil {
		t.Fatal("restored original did not recover", reply.Get("error"))
	}
}
