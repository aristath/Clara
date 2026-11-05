package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	identity "github.com/aristath/go-identity"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPublicOnlySettingsReadSurvivesReplacementWithoutBecomingDefaults(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "shared/settings.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"defaultModel":"configured"}`), 0600); err != nil {
		t.Fatal(err)
	}
	var cached *j.Object
	pushes := 0
	effect := func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatal("unexpected callback", action)
		}
		if args != nil {
			cached = args.(*j.Object)
			pushes++
		}
		return cached, nil
	}
	h := New(root, root, "user-1", effect)
	for range 2 {
		w := httptest.NewRecorder()
		h.Serve(w, httptest.NewRequest("GET", "/api/settings", nil), "user-1", false)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if pushes != 1 || cached == nil {
		t.Fatal("public reads did not mirror changed observations exactly once", pushes)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	h = New(root, root, "user-1", effect)
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", "/api/settings", nil), "user-1", false)
	if w.Code != 500 {
		t.Fatal("public-only known record became defaults after replacement", w.Code, w.Body.String())
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("read recreated missing configuration", err)
	}
}

func TestPublicIdentityPlansAreRetainedBeforePublicationAndRecoveredAfterLostSettlement(t *testing.T) {
	root := t.TempDir()
	var mu sync.Mutex
	var pending *j.Object
	var source any
	settlements := 0
	effect := func(_ context.Context, action, _ string, args any) (any, error) {
		if action != "domainObservations" {
			t.Error("unexpected effect", action)
		}
		mu.Lock()
		defer mu.Unlock()
		if input, ok := args.(*j.Object); ok {
			if value := input.Get("source"); value != nil {
				source = value
			}
			if value, ok := input.Get("pending").(*j.Object); ok {
				pending = j.Clone(value).(*j.Object)
				for _, target := range []string{"soul", "user"} {
					reply := identity.Run(identity.Request{UsersRoot: filepath.Join(root, "users"), User: "user-1", DefaultUser: "user-1", Op: "read", Target: target})
					if reply.Error != "" || reply.Result.(*identity.Revision) != nil {
						t.Error("publication preceded its retained plan", target, reply)
					}
				}
			}
			if input.Get("settled") != nil {
				settlements++
				if settlements == 1 {
					return nil, errors.New("completion acknowledgement lost")
				}
				pending = nil
			}
		}
		active := []any{}
		if pending != nil {
			active = append(active, j.Clone(pending))
		}
		return j.New("source", source, "active", active), nil
	}
	h := New(root, root, "user-1", effect)
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("PUT", "/api/identity", bytes.NewBufferString(`{"soul":"soul","user":"user","expectedVersions":{"soul":0,"user":0}}`)), "user-1", false)
	if w.Code != 500 || pending == nil || len(pending.Get("plans").([]any)) != 2 {
		t.Fatal("combined editor plans were not retained", w.Code, w.Body.String(), pending)
	}
	// A newer accepted edit must remain intact when the retained completion is replayed.
	q := identity.Request{UsersRoot: filepath.Join(root, "users"), User: "user-1", DefaultUser: "user-1"}
	if reply := h.identity.Mutate(q, []identity.Request{{Action: "save", Target: "user", Content: "newer", Expected: "1"}}, nil); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	h.Close()
	// The retained consumer is transport-derived. Use a real exited process to
	// exercise replacement recovery without terminating this test process.
	child := exec.Command("true")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	process := storage.WriterIdentity(child.Process.Pid)
	if err := child.Wait(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	pending.Set("consumer", process)
	mu.Unlock()
	replacement := New(root, root, "user-1", effect)
	defer replacement.Close()
	if err := replacement.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(3 * time.Second)
	for {
		mu.Lock()
		done := pending == nil
		mu.Unlock()
		if done {
			break
		}
		select {
		case <-deadline:
			t.Fatal("public editor continuation was not settled by its replacement")
		case <-time.After(10 * time.Millisecond):
		}
	}
	q.Op, q.Target = "read", "user"
	if reply := identity.Run(q); reply.Error != "" || reply.Result.(*identity.Revision).Content != "newer" || reply.Result.(*identity.Revision).Version != 2 {
		t.Fatalf("recovery replaced newer identity: %+v", reply)
	}
}

func TestPublicObservationAcknowledgementFailureRetainsKnownStateForRetry(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "shared/settings.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"defaultModel":"configured"}`), 0600); err != nil {
		t.Fatal(err)
	}
	var cached *j.Object
	pushes := 0
	effect := func(_ context.Context, _ string, _ string, args any) (any, error) {
		if args != nil {
			pushes++
			if pushes == 1 {
				return nil, errors.New("cache connection interrupted")
			}
			cached = args.(*j.Object)
		}
		return cached, nil
	}
	h := New(root, root, "user-1", effect)
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", "/api/settings", nil), "user-1", false)
	if w.Code != 503 {
		t.Fatal("failed observation handoff reported success", w.Code)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", "/api/settings", nil), "user-1", false)
	if w.Code != 500 || cached == nil || pushes != 2 {
		t.Fatal("retry forgot known storage", w.Code, pushes)
	}
	if states := cached.Get("observation").(*j.Object).Get("states").([]any); len(states) == 0 {
		t.Fatal("no observations retained")
	}
}
