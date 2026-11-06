package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestConversationExecutionEffectsRecoverWithoutRepeatingHistoryMutation(t *testing.T) {
	for _, action := range []string{"conversationStop", "conversationVoice"} {
		t.Run(action, func(t *testing.T) {
			root := t.TempDir()
			var unavailable, completed atomic.Bool
			h := New(root, root, "user-1", func(_ context.Context, current, _ string, args any) (any, error) {
				if current == "conversationStop" && args.(*j.Object).Get("capture") == true {
					return j.New("runId", nil, "jobs", []any{}), nil
				}
				if current == action {
					if unavailable.Load() {
						return nil, errors.New("execution callback temporarily unavailable")
					}
					completed.Store(true)
				}
				return nil, nil
			})
			defer h.Close()
			fields := j.New("directory", filepath.Join(root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Example")
			if _, err := h.conversationMutation(context.Background(), "user-1", fields, "create"); err != nil {
				t.Fatal(err)
			}
			unavailable.Store(true)
			command := "clear"
			if action == "conversationVoice" {
				command = "session-update"
				fields.Set("changes", j.New("listening_mode", "wake"))
			}
			if _, err := h.conversationMutation(context.Background(), "user-1", fields, command); err == nil {
				t.Fatal("unavailable execution effect was falsely acknowledged")
			}
			if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "append", "role", "user", "content", "Newer input", "requestId", "newer", "now", float64(time.Now().UnixMilli())))); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "users/user-1/chats/chat.md")
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			unavailable.Store(false)
			deadline := time.Now().Add(3 * time.Second)
			for !completed.Load() && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if !completed.Load() {
				t.Fatal("execution callback did not recover")
			}
			after, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(before, after) {
				t.Fatal("callback recovery republished discarded history or overwrote newer input")
			}
		})
	}
}

func TestConversationHTTPUsesNativeRecordsAndExistingExecutionEffects(t *testing.T) {
	root := t.TempDir()
	effects := []string{}
	var h *Handler
	h = New(root, root, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		effects = append(effects, action)
		switch action {
		case "conversationContext":
			return j.New("executionHost", "test-host", "running", []any{}), nil
		case "conversationChanges":
			fields := args.(*j.Object).Get("fields").(*j.Object)
			plan, _ := fields.Get("plan").(*j.Object)
			if plan.Get("change") == "unlock" {
				unlocked, err := h.conversationAccess(user, j.New("command", "list"))
				if err != nil || !slices.Contains(unlocked.([]any), fields.Get("sessionId")) {
					t.Fatal("unlock notification preceded committed grant", err)
				}
			}
		}

		return nil, nil
	})
	defer h.Close()
	request := func(method, path string, input any, status int) any {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, path, bytes.NewReader(j.Encode(input)))
		if !h.Serve(w, r, "user-1", false) {
			t.Fatalf("unowned: %s %s", method, path)
		}
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		value, err := j.Decode(w.Body.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	session := request("POST", "/api/sessions", j.New("name", "Pasta"), 201).(*j.Object)
	id := stringValue(session.Get("id"))
	if len(id) != 36 || session.Get("name") != "Pasta" {
		t.Fatal(string(j.Encode(session)))
	}
	path := "/api/sessions/" + id
	request("PUT", path, j.New("chat_brain", "subconscious", "advanced_tools_enabled", true), 200)
	message := request("POST", path+"/messages", j.New("role", "assistant", "content", "Use tomatoes and basil"), 200).(*j.Object)
	messages := request("GET", path+"/messages", nil, 200).([]any)
	token := messages[0].(*j.Object).Get("read_token")
	if token == nil {
		t.Fatal("native read token omitted")
	}
	request("POST", path+"/read", j.New("messages", []any{j.New("id", j.String(message.Get("id")), "token", token)}), 200)
	read := request("GET", path, nil, 200).(*j.Object)
	if read.Get("unread") != false || read.Get("chat_brain") != "subconscious" {
		t.Fatal(string(j.Encode(read)))
	}
	reactionPath := "/api/messages/" + j.String(message.Get("id")) + "/reaction"
	request("PUT", reactionPath, j.New("type", "heart"), 200)
	request("GET", path+"/reactions", nil, 200)
	request("POST", path+"/privacy", j.New("password", "test password"), 200)
	request("GET", path+"/messages", nil, 423)
	request("POST", path+"/unlock", j.New("password", "wrong password"), 401)
	request("POST", path+"/unlock", j.New("password", "test password"), 200)
	request("GET", path+"/messages", nil, 200)
	request("DELETE", path+"/messages", nil, 200)
	request("DELETE", path, nil, 200)
	request("GET", path, nil, 404)
	for _, required := range []string{"conversationChanges", "conversationReadChanged", "conversationStop"} {
		found := false
		for _, effect := range effects {
			found = found || effect == required
		}
		if !found {
			t.Fatalf("execution callback missing: %s", required)
		}
	}
}

func TestConversationSavedResultRecoveryDoesNotOverwriteNewerEdits(t *testing.T) {
	root := t.TempDir()
	var unavailable atomic.Bool
	var restored atomic.Bool
	h := New(root, root, "user-1", func(_ context.Context, action, _ string, _ any) (any, error) {
		if action == "conversationChanges" {
			if unavailable.Load() {
				return nil, errors.New("execution subscription temporarily unavailable")
			}
			restored.Store(true)
		}
		return nil, nil
	})
	defer h.Close()
	fields := j.New("directory", filepath.Join(root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "First")
	if _, err := h.conversationMutation(context.Background(), "user-1", fields, "create"); err != nil {
		t.Fatal(err)
	}
	unavailable.Store(true)
	restored.Store(false)
	fields.Set("changes", j.New("name", "Accepted edit"))
	if _, err := h.conversationMutation(context.Background(), "user-1", fields, "session-update"); err == nil {
		t.Fatal("failed callback falsely acknowledged")
	}
	// A later edit is canonical while only the accepted result's notification is pending.
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "session-update", "now", float64(time.Now().UnixMilli()+1000), "changes", j.New("name", "Newer edit")))); err != nil {
		t.Fatal(err)
	}
	unavailable.Store(false)
	deadline := time.Now().Add(3 * time.Second)
	for !restored.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !restored.Load() {
		t.Fatal("saved result did not recover")
	}
	value, err := h.conversationRead(fields, "session")
	if err != nil || value.(*j.Object).Get("name") != "Newer edit" {
		t.Fatalf("recovery overwrote later edit: %s %v", j.Encode(value), err)
	}
}

func TestConversationDeleteReservesAdmissionsBeforeExecutionCallback(t *testing.T) {
	root := t.TempDir()
	stopped, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	h := New(root, root, "user-1", func(ctx context.Context, action, _ string, _ any) (any, error) {
		if action == "conversationStop" {
			once.Do(func() { close(stopped) })
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return nil, nil
	})
	defer h.Close()
	fields := j.New("directory", filepath.Join(root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Example")
	if _, err := h.conversationMutation(context.Background(), "user-1", fields, "create"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := h.conversationMutation(context.Background(), "user-1", fields, "delete"); done <- err }()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("execution callback was not reached")
	}
	defer onceRelease(release)
	_, err := h.conversationState("chatRun", fields.Copy().Merge(j.New("command", "create", "runId", "new-run", "now", float64(10000))))
	if err == nil || err.Error() != "Conversation is being deleted" {
		t.Fatalf("new admission during cancellation: %v", err)
	}
	onceRelease(release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("deletion did not finish")
	}
	value, err := h.conversationRead(fields, "session")
	if err != nil || value != nil {
		t.Fatal("deletion incomplete", value, err)
	}
}

func onceRelease(ch chan struct{}) {
	select {
	case <-ch:
	default:
		close(ch)
	}
}

// These request-order contracts come from the TS route bodies: privacy validates
// its input before lookup, metadata parses JSON before lookup, and messages
// require an existing session before consuming its body.
func TestConversationMissingSessionRequestOrder(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", func(context.Context, string, string, any) (any, error) { return nil, nil })
	defer h.Close()
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{
		{"POST", "/api/sessions/missing/privacy", `{}`, 400},
		{"POST", "/api/sessions/missing/privacy", `{"password":"fixture"}`, 404},
		{"POST", "/api/sessions/missing/unlock", `{}`, 400},
		{"POST", "/api/sessions/missing/unlock", `{"password":""}`, 404},
		{"DELETE", "/api/sessions/missing/privacy", ``, 404},
		{"DELETE", "/api/sessions/missing/unlock", ``, 404},
		{"PUT", "/api/sessions/missing", `{`, 400},
		{"PUT", "/api/sessions/missing", `{"name":3}`, 404},
		{"POST", "/api/sessions/missing/messages", `{`, 404},
		{"POST", "/api/sessions/missing/read", `{`, 400},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(tc.method, tc.path, bytes.NewBufferString(tc.body))
		if !h.Serve(w, r, "user-1", false) || w.Code != tc.status {
			t.Fatalf("%s %s %s: %d %s", tc.method, tc.path, tc.body, w.Code, w.Body.String())
		}
	}
}
