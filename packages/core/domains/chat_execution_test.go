package domains

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeChatSessionWaitIncludesExpiredTerminalCleanup(t *testing.T) {
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Completed answer.\"}}]}\n\ndata: [DONE]\n\n")
	})
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Cleanup", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	old, newer := make(chan struct{}), make(chan struct{})
	var releaseOld, releaseNew sync.Once
	defer releaseOld.Do(func() { close(old) })
	defer releaseNew.Do(func() { close(newer) })
	entered := make(chan string, 2)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "release" {
			id := stringValue(objectValue(q.Get("fields")).Get("id"))
			var gate chan struct{}
			switch id {
			case chatLeaseID(h.chatOwner, "old-run"):
				gate = old
			case chatLeaseID(h.chatOwner, "new-run"):
				gate = newer
			}
			if gate != nil {
				entered <- id
				select {
				case <-gate:
				case <-ctx.Done():
					return nil, context.Cause(ctx)
				}
			}
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, id := range []string{"old-run", "new-run"} {
		if _, err := h.startPersistentChat(ctx, "user-1", id, j.New("sessionId", "chat", "messages", []any{})); err != nil {
			t.Fatal(err)
		}
		select {
		case <-entered:
		case <-ctx.Done():
			t.Fatal("terminal run did not reach resource cleanup", context.Cause(ctx))
		}
	}
	retired, err := h.liveRuns.Cleanup(ctx, float64(time.Now().Add(11*time.Minute).UnixMilli()))
	if err != nil || len(retired) != 2 {
		t.Fatal("fixture did not expire both terminal replays", retired, err)
	}
	h.forgetChatRuns(retired)
	if err := h.waitChatSession(ctx, "another-user", "chat"); err != nil {
		t.Fatal("unrelated profile waited for foreign cleanup", err)
	}
	finished := make(chan error, 1)
	go func() { finished <- h.waitChatSession(ctx, "user-1", "chat") }()
	select {
	case err := <-finished:
		t.Fatal("session wait ignored unfinished expired invocations", err)
	case <-time.After(20 * time.Millisecond):
	}
	releaseNew.Do(func() { close(newer) })
	select {
	case err := <-finished:
		t.Fatal("session wait ignored older cleanup after the latest finished", err)
	case <-time.After(20 * time.Millisecond):
	}
	releaseOld.Do(func() { close(old) })
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("completed resource cleanup remained blocked", context.Cause(ctx))
	}
	h.chatMu.Lock()
	defer h.chatMu.Unlock()
	if len(h.chatRuns) != 0 {
		t.Fatal("expired invocations stayed retained after cleanup", len(h.chatRuns))
	}
}

func TestNativeChatLifetimeSurvivesLostObservationAndCancelsItsExactModel(t *testing.T) {
	for _, mode := range []string{"abort", "shutdown", "provider-replaced"} {
		t.Run(mode, func(t *testing.T) {
			started, disconnected := make(chan struct{}), make(chan struct{})
			releaseStarted, releaseAllowed := make(chan struct{}), make(chan struct{})
			var cleanup sync.Once
			defer cleanup.Do(func() { close(releaseAllowed) })
			if mode != "shutdown" {
				cleanup.Do(func() { close(releaseAllowed) })
			}
			var models, released atomic.Int32
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/models" {
					jsonResponse(w, 200, []any{j.New("id", "lifetime-model", "context", float64(200000))})
					return
				}
				if r.URL.Path == "/api/aliases" {
					jsonResponse(w, 200, []any{})
					return
				}
				if _, err := body(r); err != nil {
					t.Error(err)
				}
				if models.Add(1) == 1 {
					close(started)
				}
				<-r.Context().Done()
				close(disconnected)
			}))
			defer provider.Close()
			var physical atomic.Value
			physical.Store("retained-provider")
			h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
				q := objectValue(args)
				if action == "jobProvider" {
					return j.New("host", physical.Load(), "calls", []any{}), nil
				}
				if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
					if q.Get("operation") == "release" {
						released.Add(1)
						close(releaseStarted)
						<-releaseAllowed
					}
					return j.New("handles", []any{}, "states", []any{}), nil
				}
				return j.New(), nil
			})
			if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Useful native instructions {{CHAT_MESSAGES}}"), 0600); err != nil {
				t.Fatal(err)
			}
			if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", provider.URL+"/v1", "defaultModel", "lifetime-model", "contextSize", float64(200000), "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
				t.Fatal(j.Encode(reply))
			}
			request := j.New("user", "user-1", "executionHost", "retained-provider", "id", "native-lifetime", "command", "execute", "body", j.New("messages", []any{j.New("role", "user", "content", "Wait for cancellation")}))
			create := h.liveRunCall(context.Background(), j.New("user", "user-1", "executionHost", "retained-provider", "callId", "native-lifetime", "request", j.New("command", "create", "id", "native-lifetime", "sessionId", "")))
			if create.Has("error") {
				t.Fatal(j.Encode(create))
			}
			observation, cancelObservation := context.WithCancel(context.Background())
			first := make(chan *j.Object, 1)
			go func() { first <- h.chatExecutionCall(observation, request) }()
			select {
			case <-started:
			case <-time.After(10 * time.Second):
				t.Fatal("native model never started")
			}
			cancelObservation()
			select {
			case reply := <-first:
				if reply.Get("error") == nil {
					t.Fatal("lost observation did not stop waiting", j.Encode(reply))
				}
			case <-time.After(10 * time.Second):
				t.Fatal("disconnected caller remained blocked")
			}
			if len(h.nativeAgentWork()) != 1 || models.Load() != 1 {
				t.Fatal("native model lifetime was tied to transport", h.nativeAgentWork(), models.Load())
			}
			if mode == "provider-replaced" {
				physical.Store("replacement-provider")
				if _, err := h.chatExecutionOwner(context.Background(), "user-1", j.New()); err != nil {
					t.Fatal(err)
				}
				state, err := h.liveRuns.Snapshot("user-1", "native-lifetime")
				if err != nil || state.Get("status") != "running" || state.Get("executionHost") != h.chatOwner || models.Load() != 1 {
					t.Fatal("physical replacement changed the native model lifetime", state, err, models.Load())
				}
				select {
				case <-disconnected:
					t.Fatal("physical replacement cancelled the native model connection")
				default:
				}
				if stale := h.chatExecutionCall(context.Background(), request); !stale.Has("error") || stale.Has("next") {
					t.Fatal("old transport could reclaim the model owner", stale)
				}
				request = request.Copy().Merge(j.New("executionHost", "replacement-provider"))
			}
			second := make(chan *j.Object, 1)
			go func() { second <- h.chatExecutionCall(context.Background(), request) }()
			if mode == "shutdown" {
				stopped := make(chan *j.Object, 1)
				go func() {
					stopped <- h.chatExecutionCall(context.Background(), j.New("command", "shutdown", "user", "user-1", "executionHost", "retained-provider"))
				}()
				select {
				case <-releaseStarted:
				case <-time.After(10 * time.Second):
					t.Fatal("shutdown did not cancel the native model and reach resource cleanup")
				}
				select {
				case reply := <-stopped:
					t.Fatal("shutdown returned before native resource cleanup", reply)
				default:
				}
				if len(h.nativeAgentWork()) != 1 {
					t.Fatal("busy facts ended before resource cleanup")
				}
				cleanup.Do(func() { close(releaseAllowed) })
				select {
				case reply := <-stopped:
					if reply.Has("error") {
						t.Fatal(string(j.Encode(reply)))
					}
				case <-time.After(10 * time.Second):
					t.Fatal("shutdown did not settle after native cleanup")
				}
			} else {
				abort := h.liveRuns.Call(context.Background(), j.New("command", "abort", "userId", "user-1", "id", "native-lifetime", "callId", "abort-exact-run"))
				if abort.Has("error") {
					t.Fatal(j.Encode(abort))
				}
			}
			select {
			case reply := <-second:
				if reply.Has("error") {
					t.Fatal(j.Encode(reply))
				}
			case <-time.After(10 * time.Second):
				t.Fatal("native cancellation did not settle")
			}
			select {
			case <-disconnected:
			case <-time.After(10 * time.Second):
				t.Fatal("native model connection survived exact-run cancellation")
			}
			state, err := h.liveRuns.Snapshot("user-1", "native-lifetime")
			if err != nil || state.Get("status") != "cancelled" || models.Load() != 1 || released.Load() != 1 || len(h.nativeAgentWork()) != 0 {
				t.Fatal(string(j.Encode(state)), err, models.Load(), released.Load(), h.nativeAgentWork())
			}
			if err := h.waitChatRun(context.Background(), "user-1", "native-lifetime"); err != nil {
				t.Fatal(err)
			}

		})
	}
}
