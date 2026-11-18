package domains

import (
	"context"
	"errors"
	"fmt"
	"io"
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

func TestNativeIsolatedModelSurvivesPhysicalProviderReplacement(t *testing.T) {
	for _, scenario := range []string{"handoff", "cancelled-observer", "superseded-provider", "publication-repair", "clear-after-provider-replaced"} {
		t.Run(scenario, func(t *testing.T) {
			disconnected := make(chan struct{})
			started, held := make(chan struct{}), make(chan struct{})
			release := sync.OnceFunc(func() { close(held) })
			var requests atomic.Int32
			server := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.Method == "GET" {
					fmt.Fprint(w, `[{"id":"handoff-model","context":200000}]`)
					return
				}
				if requests.Add(1) == 1 {
					close(started)
				}
				_, _ = io.Copy(io.Discard, r.Body)
				if scenario == "clear-after-provider-replaced" {
					select {
					case <-r.Context().Done():
					case <-held:
					}
					close(disconnected)
					return
				}
				<-held
				fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"content":"Retained native answer"}}]}`)
			})))
			t.Cleanup(func() { release(); server.Close() })
			var provider atomic.Value
			provider.Store("original-provider")
			verified := make(chan struct{})
			verifiedOnce := sync.OnceFunc(func() { close(verified) })
			var unavailable atomic.Bool
			unavailable.Store(scenario == "publication-repair")
			repairing := make(chan struct{})
			repairOnce := sync.OnceFunc(func() { close(repairing) })
			var mu sync.Mutex
			active := map[string]*j.Object{}
			app, err := filepath.Abs("../../..")
			if err != nil {
				t.Fatal(err)
			}
			h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, _ string, value any) (any, error) {
				input := objectValue(value)
				if scenario == "clear-after-provider-replaced" && action == "conversationChanges" {
					return nil, nil
				}
				if action == "contextProvider" && input.Get("provider") == "agent-work-change" {
					return nil, nil // Remaining observers receive only busy wakeups.
				}
				if action == "jobProvider" {
					if input.Get("host") == "replacement-provider" {
						verifiedOnce()
					}
					if input.Get("command") != "list" {
						t.Error("native model was delegated to the physical provider", input)
					}
					return j.New("host", provider.Load(), "calls", []any{}), nil
				}
				if action != "domainObservations" {
					return nil, fmt.Errorf("unexpected model callback: %s", action)
				}
				mu.Lock()
				defer mu.Unlock()
				if pending := objectValue(input.Get("pending")); pending != nil {
					if objectValue(pending.Get("nativeModel")).Get("reply") != nil && unavailable.Load() {
						repairOnce()
						return nil, errors.New("native reply observation temporarily unavailable")
					}
					id := stringValue(pending.Get("callId"))
					if active[id].Get("completed") == nil || pending.Get("completed") != nil {
						active[id] = j.Clone(pending).(*j.Object)
					}
				}
				if id := stringValue(input.Get("settled")); id != "" {
					delete(active, id)
				}
				rows := []any{}
				for id, pending := range active {
					if input.Get("lookupCall") == nil || input.Get("lookupCall") == id {
						rows = append(rows, j.Clone(pending))
					}
				}
				return j.New("active", rows), nil
			})
			t.Cleanup(func() { release(); h.Close() })
			if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1", "chats"), 0o700); err != nil {
				t.Fatal(err)
			}
			if saved := h.setting("user-1", "save-device", j.New("llmBaseUrl", server.URL+"/v1", "llmApiKey", "fixture", "defaultModel", "handoff-model", "mcpServers", []any{})); saved.Has("error") {
				t.Fatal(saved)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			original, err := h.executionOwner(ctx, j.New("executionHost", provider.Load()))
			if err != nil {
				t.Fatal(err)
			}
			if err := original.host.Discover(filepath.Join(h.root, "users"), []any{"user-1"}); err != nil {
				t.Fatal(err)
			}
			profile, err := original.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := h.conversationState("mutation", j.New("command", "create", "now", float64(1000), "directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Native inference")); err != nil {
				t.Fatal(err)
			}
			job, err := profile.Enqueue(j.New("name", "spawn_agent", "callId", "model-handoff", "args", j.New("prompt", "Keep this accepted native request."), "owner", j.New("userId", "user-1", "runId", "model-handoff", "profile", "playbooks", "sessionId", "chat", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
			if err != nil {
				t.Fatal(err)
			}
			if err := profile.Tick(); err != nil {
				t.Fatal(err)
			}
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("native inference did not start", ctx.Err())
			}
			if scenario == "publication-repair" {
				release()
				select {
				case <-repairing:
				case <-ctx.Done():
					t.Fatal("native reply did not reach retained publication repair", ctx.Err())
				}
			}
			provider.Store("replacement-provider")
			if scenario == "clear-after-provider-replaced" {
				cleared := make(chan error, 1)
				go func() {
					_, err := h.conversationMutation(ctx, "user-1", j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1"), "clear")
					cleared <- err
				}()
				select {
				case err := <-cleared:
					if err != nil {
						t.Fatal(err)
					}
				case <-ctx.Done():
					t.Fatal("clear waited for native inference before cancelling it")
				}
				select {
				case <-disconnected:
				case <-ctx.Done():
					t.Fatal("clear did not cancel the original native HTTP request")
				}
				settled, err := profile.Wait(ctx, stringValue(job.Get("id")))
				if err != nil || !executionTerminal(settled) || settled.Get("cancelRequested") != true || requests.Load() != 1 {
					t.Fatal("clear lost or repeated original native work", settled, err, requests.Load())
				}
				return
			}
			if scenario == "cancelled-observer" {
				interrupted, stop := context.WithTimeout(ctx, 10*time.Millisecond)
				_, err := h.executionOwner(interrupted, j.New("executionHost", provider.Load()))
				stop()
				if !errors.Is(err, context.DeadlineExceeded) || original.host.ObservationContext().Err() != nil || requests.Load() != 1 {
					t.Fatal("cancelled handoff disturbed accepted native work", err, requests.Load())
				}
			}
			type handoff struct {
				owner *executionRuntime
				err   error
			}
			changed := make(chan handoff, 1)
			requested := provider.Load()
			go func() {
				owner, err := h.executionOwner(ctx, j.New("executionHost", requested))
				changed <- handoff{owner, err}
			}()
			if scenario == "superseded-provider" {
				select {
				case <-verified:
				case <-time.After(25 * time.Millisecond):
				}
				provider.Store("newest-provider")
				release()
				select {
				case stale := <-changed:
					if stale.err == nil || original.host.ObservationContext().Err() != nil {
						t.Fatal("superseded waiting provider replaced the live authority", stale.err)
					}
				case <-ctx.Done():
					t.Fatal("superseded provider handoff did not settle", ctx.Err())
				}
				go func() {
					owner, err := h.executionOwner(ctx, j.New("executionHost", provider.Load()))
					changed <- handoff{owner, err}
				}()
			}
			var next handoff
			select {
			case next = <-changed:
			case <-original.host.ObservationContext().Done():
				release()
				select {
				case next = <-changed:
				case <-ctx.Done():
					t.Fatal("physical provider handoff did not settle", ctx.Err())
				}
			case <-time.After(25 * time.Millisecond):
				// A graceful handoff can keep its observation context alive until
				// useful inference finishes; it need not return before this reply.
				unavailable.Store(false)
				release()
				select {
				case next = <-changed:
				case <-ctx.Done():
					t.Fatal("drained physical provider handoff did not settle", ctx.Err())
				}
			case <-ctx.Done():
				t.Fatal("physical provider handoff did not begin", ctx.Err())
			}
			release()
			if next.err != nil {
				t.Fatal(next.err)
			}
			if err := next.owner.host.Discover(filepath.Join(h.root, "users"), []any{"user-1"}); err != nil {
				t.Fatal(err)
			}
			current, err := next.owner.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			if err := current.Recover(); err != nil {
				t.Fatal(err)
			}
			if err := current.Tick(); err != nil {
				t.Fatal(err)
			}
			settled, err := current.Wait(ctx, stringValue(job.Get("id")))
			if err != nil || settled.Get("status") != "succeeded" || objectValue(settled.Get("result")).Get("text") != "Retained native answer" || requests.Load() != 1 {
				t.Fatal("physical provider replacement interrupted or repeated native inference", string(j.Encode(settled)), err, requests.Load())
			}
		})
	}
}
