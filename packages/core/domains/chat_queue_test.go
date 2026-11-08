package domains

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The remaining host carries opaque native receipts; it does not decide or
// execute their continuations. Keep that contract in controlled-provider tests.
func nativeTestObservations() func(any) *j.Object {
	var mu sync.Mutex
	pending := map[string]*j.Object{}
	return func(args any) *j.Object {
		mu.Lock()
		defer mu.Unlock()
		q := objectValue(args)
		if next := objectValue(q.Get("pending")); next != nil {
			id := stringValue(next.Get("callId"))
			if !pending[id].Has("completed") || next.Has("completed") {
				pending[id] = objectValue(j.Clone(next))
			}
		}
		delete(pending, stringValue(q.Get("settled")))
		active := []any{}
		for _, frame := range pending {
			active = append(active, j.Clone(frame))
		}
		return j.New("active", active)
	}
}

func nativeQueueFixture(t *testing.T, complete func(http.ResponseWriter, *http.Request, *j.Object)) *Handler {
	t.Helper()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/models" {
			jsonResponse(w, 200, []any{j.New("id", "queue-model", "context", float64(200000))})
			return
		}
		if r.URL.Path == "/api/aliases" {
			jsonResponse(w, 200, []any{})
			return
		}
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		if input.Get("max_tokens") == float64(32) {
			jsonResponse(w, 200, j.New("choices", []any{j.New("message", j.New("content", "Queue topic"), "finish_reason", "stop")}))
			return
		}
		complete(w, r, input)
	}))
	t.Cleanup(provider.Close)
	observations := nativeTestObservations()
	models := nativeTestModelRequests(t)
	javascript := nativeTestJavascriptWorkers(t)
	h := New(t.TempDir(), contextApp(t), "user-1", func(ctx context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" {
			return observations(args), nil
		}
		if action == "jobProvider" {
			if reply, handled, err := javascript(ctx, q); handled {
				return reply, err
			}
			if reply, handled := models(q); handled {
				return reply, nil
			}
			return j.New("host", "queue-provider", "calls", []any{}), nil
		}
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1"}, nil })
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Native queue context {{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", provider.URL+"/v1", "defaultModel", "queue-model", "contextSize", float64(200000), "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	return h
}

func TestNativeChatQueueRecoversAReplacedModelOwnerBeforeBusyAdmission(t *testing.T) {
	var calls atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Recovered native answer.\"}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Recovery", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", "accepted-input", "content", string(j.Encode(conversations.NormalizeContent("Accepted before replacement"))), "options", "{}"))); err != nil {
		t.Fatal(err)
	}
	value, err := h.jobCall("user-1", "queuePlan", j.New("sessionId", "chat", "running", false, "locked", false, "privateEnabled", true))
	if err != nil {
		t.Fatal(err)
	}
	claim := objectValue(objectValue(value).Get("run"))
	if claim == nil {
		t.Fatal("fixture did not claim its accepted input", value)
	}
	if err := h.liveRuns.BindHost(context.Background(), "replaced-model-owner"); err != nil {
		t.Fatal(err)
	}
	reply := h.liveRuns.Call(context.Background(), fields.Copy().Merge(j.New("command", "create", "executionHost", "replaced-model-owner", "id", claim.Get("runId"), "callId", claim.Get("runId"))))
	if reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if reply := h.chatQueueLifecycle(context.Background(), j.New("command", "tick", "user", "user-1")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		rows, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
		if err == nil && len(values(rows)) == 1 && objectValue(values(rows)[0]).Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("restored busy flag starved the accepted queue input", rows, err, calls.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	chat, err := h.contextDocument(fields)
	users, answers := 0, 0
	for _, value := range values(chat.Get("messages")) {
		message := objectValue(value)
		if message.Get("role") == "user" {
			users++
		}
		if contextText(message) == "Recovered native answer." {
			answers++
		}
	}
	old, readErr := h.liveRuns.Snapshot("user-1", stringValue(claim.Get("runId")))
	if err != nil || readErr != nil || calls.Load() != 1 || users != 1 || answers != 1 || old.Get("status") != "interrupted" {
		t.Fatal("replacement replayed input or failed to recover", string(j.Encode(chat)), old, err, readErr, calls.Load())
	}
}

func TestNativeChatQueueAllowsIndependentConversationsWhileOneModelIsBusy(t *testing.T) {
	blocked, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	defer once.Do(func() { close(release) })
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, input *j.Object) {
		if strings.Contains(string(j.Encode(input.Get("messages"))), "Blocked input") {
			close(blocked)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Completed answer.\"}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "userId", "user-1", "now", float64(1000))
	for index, session := range []string{"a", "b"} {
		fields := fields.Copy().Merge(j.New("sessionId", session, "name", session))
		if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
			t.Fatal(err)
		}
		if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", session, "content", string(j.Encode(conversations.NormalizeContent([]string{"Blocked input", "Independent input"}[index]))), "options", "{}"))); err != nil {
			t.Fatal(err)
		}
	}
	if reply := h.chatQueueLifecycle(context.Background(), j.New("command", "tick", "user", "user-1")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	select {
	case <-blocked:
	case <-time.After(5 * time.Second):
		t.Fatal("first conversation did not start")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		rows, err := h.conversationState("queue", fields.Copy().Merge(j.New("sessionId", "b", "command", "session")))
		if err == nil && len(values(rows)) == 1 && objectValue(values(rows)[0]).Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("busy conversation prevented independent work", rows, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	rows, err := h.conversationState("queue", fields.Copy().Merge(j.New("sessionId", "a", "command", "session")))
	if err != nil || len(values(rows)) != 1 || objectValue(values(rows)[0]).Get("status") != "running" {
		t.Fatal("blocked model was interrupted to dispatch another conversation", rows, err)
	}
	once.Do(func() { close(release) })
}

func TestNativeChatQueueAcceptWakesAProfileAddedAfterStartup(t *testing.T) {
	var calls atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"New profile answer.\"}}]}\n\ndata: [DONE]\n\n")
	})
	if reply := h.chatQueueLifecycle(context.Background(), j.New("command", "tick", "user", "user-1")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	fields := j.New("directory", filepath.Join(h.root, "users/late-profile/chats"), "userId", "late-profile", "sessionId", "chat", "name", "Late profile", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	// Use the same data-only conversation API as the synchronous TS accept
	// caller. No profile-specific tick or runner callback supplies the wakeup.
	reply := h.privateCall(j.New("domain", "conversations", "request", fields.Copy().Merge(j.New("op", "autonomy", "action", "queue", "command", "accept", "requestId", "late-send", "content", string(j.Encode(conversations.NormalizeContent("First late-profile input"))), "options", "{}"))))
	if reply.Has("error") || objectValue(reply.Get("value")).Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		rows, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
		if err == nil && len(values(rows)) == 1 && objectValue(values(rows)[0]).Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("accepted work in a new profile was never dispatched", rows, err, calls.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if calls.Load() != 1 {
		t.Fatal("new profile input ran more than once", calls.Load())
	}
}

func TestNativeChatQueueOwnsOrderedDispatchAndUsesOnlyCanonicalChat(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	var calls atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, r *http.Request, _ *j.Object) {
		index := calls.Add(1)
		if index == 1 {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Answer %d.\"}}]}\n\ndata: [DONE]\n\n", index)
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Queue fixture", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	for index, text := range []string{"First queued", "Second queued"} {
		if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", text, "content", string(j.Encode(conversations.NormalizeContent(text))), "options", "{}", "now", float64(2000+index)))); err != nil {
			t.Fatal(err)
		}
	}
	if reply := h.chatQueueLifecycle(context.Background(), j.New("command", "tick", "user", "user-1")); reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		t.Fatal("native queue never started the first model")
	}
	if reply := h.chatQueueLifecycle(context.Background(), j.New("command", "tick", "user", "user-1")); reply.Has("error") {
		t.Fatal(j.Encode(reply))
	}
	value, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
	rows := values(value)
	if err != nil || len(rows) != 2 || objectValue(rows[0]).Get("status") != "running" || objectValue(rows[1]).Get("status") != "queued" || calls.Load() != 1 {
		t.Fatal("second message bypassed its active predecessor", string(j.Encode(value)), err, calls.Load())
	}
	releaseOnce.Do(func() { close(release) })
	deadline := time.Now().Add(10 * time.Second)
	for {
		value, err = h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
		rows = values(value)
		if err == nil && len(rows) == 2 && objectValue(rows[0]).Get("status") == "done" && objectValue(rows[1]).Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("native queue did not settle its ordered responses", string(j.Encode(value)), err, calls.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	chat, err := h.contextDocument(fields)
	if err != nil || calls.Load() != 2 {
		t.Fatal(chat, err, calls.Load())
	}
	messages := values(chat.Get("messages"))
	if len(messages) != 4 || contextText(objectValue(messages[0])) != "First queued" || contextText(objectValue(messages[1])) != "Answer 1." || contextText(objectValue(messages[2])) != "Second queued" || contextText(objectValue(messages[3])) != "Answer 2." {
		t.Fatal("queue changed canonical message ordering", string(j.Encode(chat)))
	}
	files, err := os.ReadDir(stringValue(fields.Get("directory")))
	names := []string{}
	for _, file := range files {
		names = append(names, file.Name())
	}
	// The existing profile-wide allocator is shared by all conversations.
	if err != nil || !slices.Equal(names, []string{".message-sequence", "chat.md"}) {
		t.Fatal("queue added another per-chat artifact", files, err)
	}
	if reply := h.chatQueueLifecycle(context.Background(), j.New("command", "stop", "user", "user-1")); reply.Has("error") || h.chatQueueCheckpoint().Get("enabled") != false {
		t.Fatal(j.Encode(reply), h.chatQueueCheckpoint())
	}
}

func TestNativeChatQueueRecoversACanonicalRegistrationWithoutRetainedLiveState(t *testing.T) {
	var calls atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Recovered unobserved registration.\"}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Unobserved registration", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", "once", "content", string(j.Encode(conversations.NormalizeContent("Accepted before owner loss"))), "options", "{}"))); err != nil {
		t.Fatal(err)
	}
	value, err := h.jobCall("user-1", "queuePlan", j.New("sessionId", "chat", "running", false, "locked", false, "privateEnabled", true))
	claim := objectValue(objectValue(value).Get("run"))
	if err != nil || claim == nil {
		t.Fatal(value, err)
	}
	// This is the exact canonical transition made before LiveRuns retains its
	// first observation. A Go loss in that window leaves no live snapshot to restore.
	if _, err := h.conversationState("chatRun", fields.Copy().Merge(j.New("command", "create", "runId", claim.Get("runId")))); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if reply := h.chatQueueLifecycle(ctx, j.New("command", "start", "user", "user-1")); reply.Has("error") {
		t.Fatal(reply)
	}
	for {
		value, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
		if err == nil && len(values(value)) == 1 && objectValue(values(value)[0]).Get("status") == "done" {
			break
		}
		if executionPause(ctx, 10*time.Millisecond, nil) != nil {
			t.Fatal("canonical registration without a retained live snapshot blocked recovery", value, err, calls.Load())
		}
	}
	chat, err := h.contextDocument(fields)
	if err != nil || calls.Load() != 1 || len(values(chat.Get("messages"))) != 2 || objectValue(objectValue(objectValue(chat.Get("state")).Get("runs")).Get(stringValue(claim.Get("runId")))).Get("status") != "interrupted" {
		t.Fatal("recovery changed accepted input or duplicated execution", chat, err, calls.Load())
	}
}
