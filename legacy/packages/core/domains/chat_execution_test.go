package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	"github.com/gorilla/websocket"
)

func TestNativeChatSessionWaitIncludesExpiredTerminalCleanup(t *testing.T) {
	for _, mode := range []string{"get", "socket", "private", "get-partial", "socket-partial", "private-partial"} {
		t.Run(mode, func(t *testing.T) {
			transport := strings.TrimSuffix(mode, "-partial")
			partial := strings.HasSuffix(mode, "-partial")
			var retirements atomic.Int32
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
				if partial && action == "domainObservations" && objectValue(q.Get("liveRun")).Get("retired") == true && retirements.Add(1) == 2 {
					return nil, errors.New("Retirement observation unavailable")
				}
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
			if _, err := h.startPersistentChat(ctx, "user-1", "completed-run", j.New("sessionId", "chat", "messages", []any{})); err != nil {
				t.Fatal(err)
			}
			if err := h.waitChatRun(ctx, "user-1", "completed-run"); err != nil {
				t.Fatal(err)
			}
			// Age actual retained terminal observations through the existing restore
			// boundary; the public transports must perform expiry and native retirement.
			for _, id := range []string{"old-run", "new-run", "completed-run"} {
				state, err := h.liveRuns.Snapshot("user-1", id)
				if err != nil || state.Get("status") != "done" {
					t.Fatal(state, err)
				}
				h.liveRuns.Restore(state.Copy().Merge(j.New("updatedAt", float64(time.Now().Add(-11*time.Minute).UnixMilli()), "version", contextNumber(state.Get("version"))+1)))
			}
			expire := func(failed bool) {
				t.Helper()
				if transport == "get" {
					w := httptest.NewRecorder()
					h.Serve(w, httptest.NewRequest("GET", "/api/chat?sessionId=chat&includeRecent=1", nil), "user-1", false)
					if failed {
						if w.Code != 503 || !strings.Contains(w.Body.String(), "Retirement observation unavailable") {
							t.Fatal("partial expiry falsely acknowledged", w.Code, w.Body.String())
						}
					} else if w.Code != 204 || w.Body.Len() != 0 {
						t.Fatal("expired GET replay was served", w.Code, w.Body.String())
					}
				} else if transport == "private" {
					reply := h.liveRunCall(ctx, j.New("user", "user-1", "waitForObservation", true, "request", j.New("command", "cleanup")))
					if failed {
						if reply.Get("error") != "Retirement observation unavailable" || reply.Get("storage") != true || reply.Get("next") == nil || reply.Has("result") || reply.Has("value") {
							t.Fatal("private partial expiry lost its recovery", reply)
						}
					} else if reply.Has("error") {
						t.Fatal(reply)
					} else {
						expected := 3
						if partial {
							expected = 2
						}
						if len(values(reply.Get("result"))) != expected {
							t.Fatal("private cleanup changed its successful retired-ID result", expected, reply)
						}
					}
				} else {
					server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", false) })))
					defer server.Close()
					dial := websocket.Dialer{Subprotocols: []string{"clara-live-v1"}}
					conn, _, err := dial.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/api/live/ws", nil)
					if err != nil {
						t.Fatal(err)
					}
					defer conn.Close()
					if hello := socketRead(t, conn); hello.Get("type") != "hello" {
						t.Fatal(hello)
					}
					socketWrite(t, conn, "type", "subscribe", "id", "chat", "channel", "chat", "sessionId", "chat", "runId", "completed-run", "allowRecent", true)
					frame := socketRead(t, conn)
					if failed {
						if frame.Get("type") != "error" || frame.Get("status") != float64(503) || frame.Get("error") != "Retirement observation unavailable" {
							t.Fatal("socket partial expiry falsely acknowledged", frame)
						}
					} else if frame.Get("type") != "subscribed" || frame.Get("metadata") != nil {
						t.Fatal("expired socket replay was served", frame)
					}
				}
			}
			if partial {
				expire(true)
				removed := 0
				for _, id := range []string{"old-run", "new-run", "completed-run"} {
					state, err := h.liveRuns.Snapshot("user-1", id)
					if err != nil {
						t.Fatal(err)
					}
					if state != nil {
						continue
					}
					removed++
					h.chatMu.Lock()
					call := h.chatRuns["user-1:"+id]
					retired := call == nil || call.retired
					h.chatMu.Unlock()
					if !retired {
						t.Fatal("partial cleanup lost an already retired native invocation", id)
					}
				}
				if removed != 1 {
					t.Fatal("fixture did not retain one successful expiry before failure", removed)
				}
			}
			expire(false)

			h.chatMu.Lock()
			older, newerCall, completedCall := h.chatRuns["user-1:old-run"], h.chatRuns["user-1:new-run"], h.chatRuns["user-1:completed-run"]
			retired := older != nil && older.retired && newerCall != nil && newerCall.retired && completedCall == nil
			h.chatMu.Unlock()
			if !retired {
				t.Fatal("transport expiry did not retire completed and pending native invocations")
			}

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
		})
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
			provider := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
			})))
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
			request := j.New("user", "user-1", "id", "native-lifetime", "command", "start", "body", j.New("messages", []any{j.New("role", "user", "content", "Wait for cancellation")}))
			observe := func(ctx context.Context) *j.Object {
				if reply := h.chatExecutionCall(ctx, request); reply.Has("error") {
					return reply
				}
				return h.chatExecutionCall(ctx, j.New("command", "wait", "user", "user-1", "id", "native-lifetime"))
			}
			observation, cancelObservation := context.WithCancel(context.Background())
			first := make(chan *j.Object, 1)
			go func() { first <- observe(observation) }()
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
				if _, err := h.executionOwner(context.Background(), j.New("executionHost", "retained-provider")); err == nil {
					t.Fatal("old transport could reclaim the model owner")
				}
			}
			second := make(chan *j.Object, 1)
			go func() { second <- observe(context.Background()) }()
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
