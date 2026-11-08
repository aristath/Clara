package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeChatQueueDispatchesWorkflowPromptsWithoutLegacyWakeScheduling(t *testing.T) {
	var requests, changes atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Worker result.\"}}]}\n\ndata: [DONE]\n\n")
	})
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "jobContext" {
			t.Error("workflow delegated live state, cancellation or scheduling to the legacy host", args)
			return nil, fmt.Errorf("unexpected workflow callback")
		}
		if action == "conversationChanges" {
			changes.Add(1)
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	x, err := h.chatExecutionOwner(ctx, "user-1", j.New("executionHost", "queue-provider"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	job, err := profile.Dispatch(ctx, j.New("name", "foreach", "callId", "prompt-loop", "owner", j.New("userId", "user-1", "runId", "parent", "profile", "chat", "workspace", filepath.Join(h.root, "users/user-1")),
		"args", j.New("items", []any{"first"}, "concurrency", float64(1), "body", j.New("prompt", "Inspect the iteration input")), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	result := objectValue(job.Get("result"))
	if job.Get("status") != "succeeded" || result.Get("ok") != true || objectValue(result.Get("data")).Get("completed") != float64(1) || requests.Load() != 1 || changes.Load() == 0 {
		t.Fatal("workflow did not collect one native queued response", string(j.Encode(job)), requests.Load(), changes.Load())
	}
	checkpoint := h.chatQueueCheckpoint()
	if checkpoint.Get("enabled") != true {
		t.Fatal("workflow wake did not enable the existing native queue", checkpoint)
	}
}

func TestNativeQueueRegistrationRetriesObserverWithoutStrandingAcceptedRun(t *testing.T) {
	for _, phase := range []string{"before", "after"} {
		t.Run(phase, func(t *testing.T) {
			var models, notifications atomic.Int32
			var admitted atomic.Value
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
				models.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"One accepted answer.\"}}]}\n\ndata: [DONE]\n\n")
			})
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "contextProvider" && q.Get("provider") == "chat-run" {
					id := stringValue(objectValue(q.Get("state")).Get("id"))
					if notifications.Add(1) == 1 {
						admitted.Store(id)
						if phase == "after" {
							if _, err := original(ctx, action, user, args); err != nil {
								return nil, err
							}
						}
						return nil, errors.New("Run observer acknowledgement lost " + phase + " delivery")
					}
					if id != admitted.Load() {
						t.Error("observer retry changed the accepted run", id, admitted.Load())
					}
				}
				return original(ctx, action, user, args)
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Lost observer", "now", float64(1000))
			if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
				t.Fatal(err)
			}
			if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", "once", "content", `"Accepted request"`, "options", "{}"))); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if reply := h.chatQueueLifecycle(ctx, j.New("command", "tick", "user", "user-1")); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			for {
				value, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
				rows := values(value)
				if err == nil && len(rows) == 1 && objectValue(rows[0]).Get("status") == "done" {
					if models.Load() != 1 || notifications.Load() != 2 || objectValue(rows[0]).Get("run_id") != admitted.Load() {
						t.Fatal("observer recovery duplicated execution or changed its identity", models.Load(), notifications.Load(), value)
					}
					break
				}
				if executionPause(ctx, 10*time.Millisecond, nil) != nil {
					t.Fatal("accepted run remained stranded after observer recovery", value, err, models.Load(), notifications.Load())
				}
			}
			chat, err := h.contextDocument(fields)
			if err != nil || len(values(chat.Get("messages"))) != 2 {
				t.Fatal("observer recovery duplicated canonical input or output", chat, err)
			}
		})
	}
}

func TestNativeQueueRecoversRegistrationRetentionFailureWithoutStrandingItsModel(t *testing.T) {
	for _, phase := range []string{"before", "after", "queue-stopped"} {
		t.Run(phase, func(t *testing.T) {
			var models, notifications atomic.Int32
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
				models.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Registered and answered once.\"}}]}\n\ndata: [DONE]\n\n")
			})
			original := h.effect
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				state := objectValue(objectValue(args).Get("liveRun"))
				if action == "domainObservations" && state.Get("status") == "running" && state.Get("phase") == "preparing" && notifications.Add(1) == 1 {
					if phase == "after" {
						if _, err := original(ctx, action, user, args); err != nil {
							return nil, err
						}
					}
					if phase == "queue-stopped" {
						h.stopChatQueue()
					}
					return nil, errors.New("Registration retained observation lost " + phase + " delivery")
				}
				return original(ctx, action, user, args)
			}
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Registration recovery", "now", float64(1000))
			if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
				t.Fatal(err)
			}
			if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", "once", "content", `"Accepted registration"`, "options", "{}"))); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			if reply := h.chatQueueLifecycle(ctx, j.New("command", "start", "user", "user-1")); reply.Has("error") {
				t.Fatal(reply)
			}
			for {
				value, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
				rows := values(value)
				if err == nil && len(rows) == 1 && objectValue(rows[0]).Get("status") == "done" {
					if models.Load() != 1 || notifications.Load() < 2 {
						t.Fatal("registration retry repeated or lost execution", models.Load(), notifications.Load())
					}
					break
				}
				if executionPause(ctx, 10*time.Millisecond, nil) != nil {
					t.Fatal("retained registration stranded accepted input", value, err, models.Load(), notifications.Load())
				}
			}
			chat, err := h.contextDocument(fields)
			if err != nil || len(values(chat.Get("messages"))) != 2 {
				t.Fatal("registration retry duplicated canonical input or output", chat, err)
			}
		})
	}
}
