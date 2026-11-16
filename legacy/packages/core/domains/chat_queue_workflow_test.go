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
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Worker result.\"}}]}\n\ndata: [DONE]\n\n")
	})
	wake := thinkingWakeFixture(h)
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "jobContext" {
			t.Error("workflow delegated live state, cancellation or scheduling to the legacy host", args)
			return nil, fmt.Errorf("unexpected workflow callback")
		}
		if action == "conversationChanges" {
			t.Error("Workflow publication delegated to Node")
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
	if job.Get("status") != "succeeded" || result.Get("ok") != true || objectValue(result.Get("data")).Get("completed") != float64(1) || requests.Load() != 1 || wake() == 0 {
		t.Fatal("workflow did not collect one native queued response", string(j.Encode(job)), requests.Load(), wake())
	}
	checkpoint := h.chatQueueCheckpoint()
	if checkpoint.Get("enabled") != true {
		t.Fatal("workflow wake did not enable the existing native queue", checkpoint)
	}
}

func TestNativeWorkflowIterationsKeepReasoningAndWorkerResultScope(t *testing.T) {
	for _, name := range []string{"foreach", "repeat"} {
		t.Run(name, func(t *testing.T) {
			var requests atomic.Int32
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				requests.Add(1)
				if input.Get("reasoning_effort") != "medium" {
					t.Error("iteration lost explicit reasoning", string(j.Encode(input)))
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"{\\\"done\\\":true}\"}}]}\n\ndata: [DONE]\n\n")
			})
			thinkingWakeFixture(h)
			configured := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
			if reply := h.setting("user-1", "save-device", configured.Copy().Merge(j.New("reasoningLevels", []any{"low", "medium", "high"}, "defaultReasoningEffort", "high"))); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			x, err := h.chatExecutionOwner(ctx, "user-1", j.New("executionHost", "queue-provider"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			args := j.New("body", j.New("prompt", "Iteration {{index}}", "reasoning_effort", "medium"))
			if name == "foreach" {
				args.Set("items", []any{"first", "second"})
			} else {
				args.Set("count", 2)
			}
			job, err := profile.Dispatch(ctx, j.New("name", name, "callId", "worker-scope", "owner", j.New("userId", "user-1", "runId", "parent", "profile", "chat", "workspace", filepath.Join(h.root, "users/user-1")), "args", args, "resources", []any{}, "dependencies", []any{}))
			result := objectValue(job.Get("result"))
			rows := values(objectValue(result.Get("data")).Get("results"))
			if err != nil || result.Get("ok") != true || requests.Load() != 2 || len(rows) != 2 {
				t.Fatal("workflow did not collect both real native iterations", err, string(j.Encode(job)), requests.Load())
			}
			sessions := []string{}
			for _, row := range rows {
				data := objectValue(objectValue(objectValue(row).Get("result")).Get("data"))
				if !j.DeepEqual(data.Get("json"), j.New("done", true)) || len(values(data.Get("child_job_ids"))) != 0 {
					t.Fatal("iteration result leaked neighboring work", string(j.Encode(row)))
				}
				session := stringValue(data.Get("session_id"))
				sessions = append(sessions, session)
				chat, err := h.contextDocument(j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", session))
				meta := objectValue(objectValue(chat.Get("metadata")).Get("meta"))
				if err != nil || meta.Get("reasoning_effort") != "medium" || objectValue(meta.Get("system")).Get("ownerUserId") != "user-1" {
					t.Fatal("canonical worker lost reasoning or scope", err, string(j.Encode(chat)))
				}
			}
			if (sessions[0] == sessions[1]) != (name == "repeat") {
				t.Fatal("worker conversation reuse changed", name, sessions)
			}
		})
	}
}

func TestNativeQueueRunsWithoutLegacyObservers(t *testing.T) {
	var models atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		models.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"One accepted answer.\"}}]}\n\ndata: [DONE]\n\n")
	})
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" {
			switch q.Get("provider") {
			case "chat-run", "agent-work-change", "agent-work", "agent-idle-facts", "sent-context":
				t.Error("Native chat required a retired Node observation", q)
				return nil, errors.New("Node is unavailable")
			}
		}
		return original(ctx, action, user, args)
	}
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "Native observers", "now", float64(1000))
	if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
		t.Fatal(err)
	}
	if _, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "accept", "requestId", "once", "content", `"Accepted request"`, "options", "{}"))); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if reply := h.chatQueueLifecycle(ctx, j.New("command", "tick", "user", "user-1")); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	for {
		value, err := h.conversationState("queue", fields.Copy().Merge(j.New("command", "session")))
		rows := values(value)
		if err == nil && len(rows) == 1 && objectValue(rows[0]).Get("status") == "done" {
			if models.Load() != 1 || !truthy(objectValue(rows[0]).Get("run_id")) {
				t.Fatal("Native observation duplicated execution or lost its identity", models.Load(), value)
			}
			break
		}
		if executionPause(ctx, 10*time.Millisecond, nil) != nil {
			t.Fatal("Accepted run waited for a Node observer", value, err, models.Load())
		}
	}
	chat, err := h.contextDocument(fields)
	if err != nil || len(values(chat.Get("messages"))) != 2 {
		t.Fatal("Native execution duplicated canonical input or output", chat, err)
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
