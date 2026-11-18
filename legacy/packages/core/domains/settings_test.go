package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDeviceReconciliationAppliesDefaultsForOmittedFieldsAndPreservesExplicitNull(t *testing.T) {
	var reconciled atomic.Int32
	h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" {
			reconciled.Add(1)
		}
		if action == "settingsDeviceApplied" {
			t.Error("Device reconciliation delegated to Node")
		}
		return nil, nil
	})
	h.configureHeartbeat(float64(2500))
	if _, err := h.callback(t.Context(), "settingsDeviceApplied", "user-1", j.New("saved", j.New())); err != nil {
		t.Fatal(err)
	}
	if h.heartbeatInterval() != float64(1500) || reconciled.Load() != 1 {
		t.Fatal("Omitted fields retained stale heartbeat or MCP configuration", h.heartbeatInterval(), reconciled.Load())
	}
	if _, err := h.callback(t.Context(), "settingsDeviceApplied", "user-1", j.New("saved", j.New("activityHeartbeatMs", nil))); err != nil {
		t.Fatal(err)
	}
	if h.heartbeatInterval() != float64(100) {
		t.Fatal("Explicit null lost its supported numeric normalization", h.heartbeatInterval())
	}
}

func settingsApplication(t *testing.T, effect func(context.Context, string, string, any) (any, error)) *Handler {
	t.Helper()
	appRoot, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(t.TempDir(), appRoot, "user-1", effect)
	t.Cleanup(h.Close)
	return h
}

func TestReplacementSettlesPublicEditorsBeforeAdmittingAnotherSave(t *testing.T) {
	child := exec.Command("sleep", "60")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	process := storage.WriterIdentity(child.Process.Pid)
	defer func() { _ = child.Process.Kill(); _ = child.Wait() }()
	var mu sync.Mutex
	pending := []*j.Object{}
	failing := true
	var source any
	applying, release := make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	effect := func(_ context.Context, action, _ string, args any) (any, error) {
		mu.Lock()
		defer mu.Unlock()
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" && objectValue(args).Get("operation") == "reconcile" {
			if failing {
				return nil, errors.New("consumer temporarily unavailable")
			}
			if objectValue(values(objectValue(objectValue(args).Get("fields")).Get("configs"))[0]).Get("name") == "second" {
				close(applying)
				mu.Unlock()
				<-release
				mu.Lock()
			}
		}
		if action != "domainObservations" {
			return nil, nil
		}
		if input, ok := args.(*j.Object); ok {
			if value := input.Get("source"); value != nil {
				source = value
			}
			if value, ok := input.Get("pending").(*j.Object); ok {
				value = j.Clone(value).(*j.Object)
				value.Set("consumer", process)
				pending = append(pending, value)
			}
			if id, ok := input.Get("settled").(string); ok {
				for i, call := range pending {
					if call.Get("callId") == id {
						pending = append(pending[:i], pending[i+1:]...)
						break
					}
				}
			}
		}
		active := []any{}
		for _, call := range pending {
			active = append(active, j.Clone(call))
		}
		return j.New("source", source, "active", active), nil
	}
	h := settingsApplication(t, effect)
	input := h.setting("user-1", "load-device", nil).Get("result").(*j.Object)
	for _, model := range []string{"first", "second"} {
		input.Set("defaultModel", model)
		input.Set("mcpServers", []any{j.New("name", model, "command", "unused")})
		if w := settingsEdit(h, input); w.Code != 500 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	h.Close()
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	mu.Lock()
	failing = false
	mu.Unlock()
	replacement := New(h.root, h.appRoot, "user-1", effect)
	defer replacement.Close()
	if err := replacement.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-applying:
	case <-time.After(3 * time.Second):
		t.Fatal("replacement lost the pending live settings application")
	}
	input.Set("defaultModel", "third")
	input.Set("mcpServers", []any{j.New("name", "third", "command", "unused")})
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- settingsEdit(replacement, input) }()
	select {
	case w := <-done:
		t.Fatalf("new editor bypassed pending reconciliation: %d %s", w.Code, w.Body.String())
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	select {
	case w := <-done:
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("reconciled editors stranded the next save")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(pending) != 0 {
		t.Fatal("completed editors retained in execution checkpoint", len(pending))
	}
}
func settingsEdit(h *Handler, value any) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/api/settings/device", bytes.NewReader(j.Encode(value)))
	w := httptest.NewRecorder()
	h.Serve(w, r, "user-1", false)
	return w
}
func TestDeviceEditorPreservesLiveVoiceDestinationAndReconcilesPublishedSettings(t *testing.T) {
	var applied atomic.Int32
	h := settingsApplication(t, func(_ context.Context, action, user string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" && objectValue(args).Get("operation") == "reconcile" {
			if user != "user-1" {
				t.Error("wrong settings callback profile", user)
			}
			change := objectValue(objectValue(args).Get("fields"))
			if objectValue(values(change.Get("configs"))[0]).Get("name") != "edited" {
				t.Error(string(j.Encode(change)))
			}
			applied.Add(1)
		}
		return nil, nil
	})
	initial := j.New("defaultModel", "previous", "wakeWord", j.New("enabled", true, "phrase", "Clara", "threshold", 0.1, "sessionId", "11111111-2222-3333-4444-555555555555", "userId", "owner", "mode", "always-on"))
	if reply := h.setting("user-1", "save-device", initial); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	input := h.setting("user-1", "load-device", nil).Get("result").(*j.Object)
	input.Set("defaultModel", "edited")
	input.Set("mcpServers", []any{j.New("name", "edited", "command", "unused")})
	input.Set("wakeWord", j.New("enabled", false, "sessionId", "", "phrase", "Hey Clara", "threshold", 0.2))
	w := settingsEdit(h, input)
	if w.Code != 200 || applied.Load() != 1 {
		t.Fatal(w.Code, w.Body.String(), applied.Load())
	}
	saved := h.setting("user-1", "load-device", nil).Get("result").(*j.Object)
	want := j.New("enabled", true, "phrase", "Hey Clara", "threshold", 0.2, "sessionId", "11111111-2222-3333-4444-555555555555", "userId", "owner", "mode", "always-on")
	gotCanonical, _ := j.Canonical(saved.Get("wakeWord"))
	wantCanonical, _ := j.Canonical(want)
	if gotCanonical != wantCanonical {
		t.Fatal("editor replaced live voice state", string(j.Encode(saved)))
	}
}
func TestDeviceEditorsStayOrderedThroughCallbacksWithoutBlockingTheirReads(t *testing.T) {
	firstApplied, release := make(chan struct{}), make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	effects := make(chan string, 2)
	var h *Handler
	h = settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" && objectValue(args).Get("operation") == "reconcile" {
			model := objectValue(values(objectValue(objectValue(args).Get("fields")).Get("configs"))[0]).Get("name").(string)
			if reply := h.setting("user-1", "load-device", nil); reply.Get("error") != nil || reply.Get("result").(*j.Object).Get("defaultModel") != model {
				t.Error("callback could not read its published settings", string(j.Encode(reply)))
			}
			effects <- model
			if model == "first" {
				close(firstApplied)
				<-release
			}
		}
		return nil, nil
	})
	first := h.setting("user-1", "load-device", nil).Get("result").(*j.Object)
	second := first.Copy()
	first.Set("defaultModel", "first")
	first.Set("mcpServers", []any{j.New("name", "first", "command", "unused")})
	second.Set("defaultModel", "second")
	second.Set("mcpServers", []any{j.New("name", "second", "command", "unused")})
	done := make(chan *httptest.ResponseRecorder, 2)
	go func() { done <- settingsEdit(h, first) }()
	select {
	case <-firstApplied:
	case <-time.After(time.Second):
		t.Fatal("first callback was not reached")
	}
	started := make(chan struct{})
	go func() { close(started); done <- settingsEdit(h, second) }()
	<-started
	select {
	case result := <-done:
		t.Fatalf("later editor bypassed reconciliation: %d %s", result.Code, result.Body.String())
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	for range 2 {
		select {
		case result := <-done:
			if result.Code != 200 {
				t.Fatal(result.Code, result.Body.String())
			}
		case <-time.After(time.Second):
			t.Fatal("editor did not resume")
		}
	}
	if <-effects != "first" || <-effects != "second" {
		t.Fatal("live effects were reordered")
	}
}
func TestUnpublishedFirstSettingsSaveDoesNotReconcileAndRecoversAfterRepair(t *testing.T) {
	var applied atomic.Int32
	h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" && objectValue(args).Get("operation") == "reconcile" {
			applied.Add(1)
		}
		return nil, nil
	})
	shared := filepath.Join(h.root, "shared")
	if err := os.WriteFile(shared, []byte("unavailable directory"), 0600); err != nil {
		t.Fatal(err)
	}
	input := j.New("llmBaseUrl", "http://fixture/v1", "llmApiKey", "synthetic", "defaultModel", "first", "mcpServers", []any{})
	if w := settingsEdit(h, input); w.Code != 500 || applied.Load() != 0 {
		t.Fatal(w.Code, w.Body.String(), applied.Load())
	}
	if data, err := os.ReadFile(shared); err != nil || string(data) != "unavailable directory" {
		t.Fatalf("unpublished save changed storage: %q %v", data, err)
	}
	if err := os.Remove(shared); err != nil {
		t.Fatal(err)
	}
	if w := settingsEdit(h, input); w.Code != 200 || applied.Load() != 1 {
		t.Fatal(w.Code, w.Body.String(), applied.Load())
	}
}
func TestPublishedSettingsStillReconcileWhenDirectoryFlushNeedsRepair(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("permissions cannot prevent root opening the directory")
	}
	var applied atomic.Int32
	h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "contextProvider" && objectValue(args).Get("provider") == "mcp-pool" && objectValue(args).Get("operation") == "reconcile" {
			applied.Add(1)
		}
		return nil, nil
	})
	if reply := h.setting("user-1", "save-device", j.New("defaultModel", "previous")); reply.Get("error") != nil {
		t.Fatal(reply.Get("error"))
	}
	shared := filepath.Join(h.root, "shared")
	if err := os.Chmod(shared, 0300); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(shared, 0700)
	input := h.setting("user-1", "load-device", nil).Get("result").(*j.Object)
	input.Set("defaultModel", "published")
	w := settingsEdit(h, input)
	if w.Code != 500 || !strings.Contains(w.Body.String(), "Settings were applied") || applied.Load() != 1 {
		t.Fatal(w.Code, w.Body.String(), applied.Load())
	}
	saved := h.setting("user-1", "load-device", nil)
	if saved.Get("error") != nil || saved.Get("result").(*j.Object).Get("defaultModel") != "published" {
		t.Fatal(string(j.Encode(saved)))
	}
	if len(h.settings.Checkpoint().Get("confirmations").([]any)) != 1 {
		t.Fatal("published settings lost their durability confirmation")
	}
	if err := os.Chmod(shared, 0700); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(2 * time.Second)
	for len(h.settings.Checkpoint().Get("confirmations").([]any)) != 0 {
		select {
		case <-deadline:
			t.Fatal("confirmation did not recover")
		case <-time.After(10 * time.Millisecond):
		}
	}
	input.Set("defaultModel", "retried")
	if w := settingsEdit(h, input); w.Code != 200 || applied.Load() != 2 {
		t.Fatal(w.Code, w.Body.String(), applied.Load())
	}
}
