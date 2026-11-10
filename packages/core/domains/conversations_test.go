package domains

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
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
	for _, action := range []string{"native-publication", "conversationVoice"} {
		t.Run(action, func(t *testing.T) {
			root := t.TempDir()
			var unavailable, completed atomic.Bool
			h := New(root, root, "user-1", func(_ context.Context, current, _ string, args any) (any, error) {
				native := current == "domainObservations" && objectValue(objectValue(args).Get("pending")).Get("saved") != nil
				if current == action || action == "native-publication" && native {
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
			completed.Store(false)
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
	var effectsMu sync.Mutex
	var h *Handler
	h = New(root, root, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		effectsMu.Lock()
		effects = append(effects, action)
		effectsMu.Unlock()
		switch action {
		case "conversationContext":
			return j.New("executionHost", "test-host", "running", []any{}), nil
		case "conversationChanges", "conversationReadChanged":
			t.Fatal("Native conversation publication delegated to Node")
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
	if h.execution != nil {
		t.Fatal("conversation editor allocated a job execution host")
	}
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
	effectsMu.Lock()
	defer effectsMu.Unlock()
	if slices.Contains(effects, "conversationStop") {
		t.Fatal("Conversation cancellation was delegated to Node")
	}
	found := false
	for _, value := range h.activity.recent("user-1", 0) {
		event := objectValue(value)
		found = found || event.Get("type") == "chat.read-state.updated" && objectValue(event.Get("event")).Get("sessionId") == id
	}
	if !found {
		t.Fatal("Native read-state publication was lost")
	}

}

func TestConversationSavedResultRecoveryDoesNotOverwriteNewerEdits(t *testing.T) {
	root := t.TempDir()
	var unavailable atomic.Bool
	var restored atomic.Bool
	h := New(root, root, "user-1", func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" && objectValue(objectValue(args).Get("pending")).Get("saved") != nil {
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

func TestConversationDeleteWaitsForEveryNativeCleanupAndReservesAdmission(t *testing.T) {
	var models atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		models.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("content", "Accepted before deletion."))})))
	})
	old, latest := make(chan struct{}), make(chan struct{})
	releaseOld := sync.OnceFunc(func() { close(old) })
	releaseLatest := sync.OnceFunc(func() { close(latest) })
	t.Cleanup(func() { releaseOld(); releaseLatest() })
	entered := make(chan string, 2)
	reserved := make(chan struct{})
	reserveOnce := sync.OnceFunc(func() { close(reserved) })
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" {
			request := objectValue(objectValue(q.Get("pending")).Get("request"))
			if request.Get("command") == "delete" && request.Get("reservation") != nil {
				reserveOnce()
			}
		}
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "release" {
			id := stringValue(objectValue(q.Get("fields")).Get("id"))
			var held <-chan struct{}
			switch id {
			case chatLeaseID(h.chatOwner, "delete-old"):
				held = old
			case chatLeaseID(h.chatOwner, "delete-latest"):
				held = latest
			}
			if held != nil {
				entered <- id
				select {
				case <-held:
				case <-ctx.Done():
					return nil, context.Cause(ctx)
				}
			}
		}
		return original(ctx, action, user, args)
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Deletion", "now", float64(1000))
	foreign := fields.Copy().Merge(j.New("directory", filepath.Join(h.root, "users/user-2/chats"), "userId", "user-2"))
	for _, scope := range []*j.Object{fields, foreign} {
		if _, err := h.conversationState("mutation", scope.Copy().Merge(j.New("command", "create"))); err != nil {
			t.Fatal(err)
		}
	}
	foreignPath := filepath.Join(h.root, "users/user-2/chats/chat.md")
	foreignBytes, err := os.ReadFile(foreignPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, id := range []string{"delete-old", "delete-latest"} {
		if _, err := h.startPersistentChat(ctx, "user-1", id, j.New("sessionId", "chat", "messages", []any{})); err != nil {
			t.Fatal(err)
		}
		select {
		case <-entered:
		case <-ctx.Done():
			t.Fatal("native reply did not reach its terminal cleanup", context.Cause(ctx))
		}
	}
	retired, err := h.liveRuns.Cleanup(ctx, float64(time.Now().Add(11*time.Minute).UnixMilli()))
	if err != nil || len(retired) != 2 {
		t.Fatal("fixture did not expire both terminal replay buffers", retired, err)
	}
	h.forgetChatRuns(retired)
	finished := make(chan error, 1)
	go func() { _, err := h.conversationMutation(ctx, "user-1", fields, "delete"); finished <- err }()
	select {
	case <-reserved:
	case <-ctx.Done():
		t.Fatal("deletion did not reserve the canonical conversation", context.Cause(ctx))
	}
	late := h.liveRuns.Call(ctx, fields.Copy().Merge(j.New("command", "create", "id", "late-reply", "executionHost", h.chatOwner)))
	if late.Get("error") != "Conversation is being deleted" {
		t.Fatal("new chat admission escaped the deletion reservation", string(j.Encode(late)))
	}
	path := filepath.Join(h.root, "users/user-1/chats/chat.md")
	retained := false
	for stage, release := range []func(){releaseLatest, releaseOld} {
		select {
		case err := <-finished:
			// A concurrent rejected registration may temporarily make live
			// reads unavailable. The public mutation retains its intent rather
			// than claiming success; its original recovery must finish deletion.
			if failed, ok := err.(failure); !ok || failed.status != 503 || failed.message != "Conversation update retained; waiting for recovery" {
				t.Fatal("deletion acknowledged or failed before native cleanup", stage, err)
			}
			retained, finished = true, nil
		case <-time.After(25 * time.Millisecond):
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatal("canonical conversation disappeared before native cleanup", stage, err)
		}
		release()
	}
	if !retained {
		select {
		case err := <-finished:
			if err != nil {
				t.Fatal(err)
			}
		case <-ctx.Done():
			t.Fatal("deletion did not finish after both cleanups", context.Cause(ctx))
		}
	}
	for {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			break
		}
		if err := executionPause(ctx, 10*time.Millisecond, nil); err != nil {
			t.Fatal("retained deletion did not recover after cleanup", err)
		}
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("canonical conversation was not physically deleted", err)
	}
	if value, err := h.conversationRead(fields, "session"); err != nil || value != nil {
		t.Fatal("deleted conversation remains visible", value, err)
	}
	if after, err := os.ReadFile(foreignPath); err != nil || !bytes.Equal(after, foreignBytes) || models.Load() != 2 {
		t.Fatal("deletion changed foreign data or repeated native inference", err, models.Load())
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
