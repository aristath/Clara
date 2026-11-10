package domains

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeExecutionDrivesTheRegistryCallback(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		// Exercise the actual callback JSON boundary, including native skills.
		j.Encode(args)
		if action == "jobProvider" {
			return j.New("host", "native-tool-test", "calls", []any{}), nil
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "native-tool-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	job, err := profile.Dispatch(ctx, j.New("name", "write_file", "callId", "direct-native", "owner", j.New("userId", "user-1", "runId", "run", "profile", "playbooks", "workspace", filepath.Join(root, "users/user-1")), "args", j.New("path", filepath.Join(root, "users/user-1/note"), "content", "Native write", "append", "on"), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	if job.Get("status") != "succeeded" {
		t.Fatal(string(j.Encode(job)))
	}
}

func TestNativeExecutionFinishesAcceptedShellPresentationAfterCancellation(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var starts atomic.Int32
	h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" && objectValue(q.Get("pending")).Get("stage") == "shell-result" {
			cancel() // The raw outcome has already been retained, before presentation.
		}
		if action == "jobProvider" {
			if q.Get("command") == "start" {
				starts.Add(1)
				return j.New("host", "accepted-shell-test", "status", "done", "receipt", "original", "value", j.New("stdout", "Accepted once", "stderr", "", "exitCode", 0)), nil
			}
			return j.New("host", "accepted-shell-test", "status", "missing", "calls", []any{}), nil
		}
		return j.New("active", []any{}), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(ctx, j.New("executionHost", "accepted-shell-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	job, err := profile.Enqueue(j.New("name", "run_shell", "callId", "original", "args", j.New("command", "controlled"), "owner", j.New("userId", "user-1", "runId", "original", "profile", "playbooks", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	result, err := x.invokeTool(ctx, job)
	if err != nil || ctx.Err() == nil || starts.Load() != 1 || objectValue(result).Get("ok") != true || objectValue(result).Get("text") != "Accepted once" {
		t.Fatal("Cancellation discarded an accepted raw outcome", string(j.Encode(result)), err, ctx.Err(), starts.Load())
	}
}

func TestNativeExecutionFinishesAcceptedMCPResultAfterCancellation(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	retained := map[string]*j.Object{}
	var starts atomic.Int32
	handle := j.New("name", "fixture", "generation", "original", "tools", []any{j.New("name", "read", "inputSchema", j.New("type", "object"))})
	h := New(t.TempDir(), app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" {
			mu.Lock()
			defer mu.Unlock()
			if pending := objectValue(q.Get("pending")); pending != nil {
				retained[stringValue(pending.Get("callId"))] = j.Clone(pending).(*j.Object)
				if pending.Get("stage") == "mcp-result" {
					cancel()
				}
			}
			rows := []any{}
			for id, pending := range retained {
				if q.Get("lookupCall") == nil || q.Get("lookupCall") == id {
					rows = append(rows, j.Clone(pending))
				}
			}
			return j.New("active", rows), nil
		}
		if action == "jobProvider" {
			if q.Get("command") == "start" {
				starts.Add(1)
				value := any(j.New("text", "Accepted MCP result", "images", []any{}, "isError", false))
				if objectValue(objectValue(q.Get("input")).Get("effect")).Get("kind") == "mcp-connect" {
					value = handle
				}
				return j.New("host", "accepted-mcp-test", "status", "done", "receipt", "original", "value", value), nil
			}
			return j.New("host", "accepted-mcp-test", "status", "missing", "calls", []any{}), nil
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(ctx, j.New("executionHost", "accepted-mcp-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	job, err := profile.Enqueue(j.New("name", "mcp__fixture__read", "callId", "original", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "original", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	definition := j.New("type", "function", "function", j.New("name", job.Get("name"), "parameters", j.New("type", "object")))
	if err := x.registerToolContext(ctx, job, j.New("selectedMcp", j.New("serverName", "fixture", "rawToolName", "read", "handle", handle, "definition", definition))); err != nil {
		t.Fatal(err)
	}
	result, err := x.invokeTool(ctx, job)
	if err != nil || ctx.Err() == nil || starts.Load() != 2 || result != "Accepted MCP result" {
		t.Fatal("Cancellation discarded an accepted MCP reply", string(j.Encode(result)), err, ctx.Err(), starts.Load())
	}
}

func TestNativeExecutionPublishesAcceptedLocalWritesAfterCancellation(t *testing.T) {
	for _, name := range []string{"notify_user", "subconscious_topics", "conversation_memory_write"} {
		t.Run(name, func(t *testing.T) {
			app, _ := filepath.Abs("../../..")
			root := t.TempDir()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "domainObservations" {
					pending := objectValue(q.Get("pending"))
					if pending.Get("stage") == "notification-notify" || pending.Get("stage") == "topic-notify" || pending.Get("saved") != nil {
						cancel() // The canonical owner has accepted the mutation.
					}
				}
				return j.New("active", []any{}), nil
			})
			t.Cleanup(h.Close)
			wakes := thinkingWakeFixture(h)
			data := seedThoughtSource(t, root, "Original")
			args := j.New("message", "Accepted notification")
			if name == "subconscious_topics" {
				args = j.New("action", "create", "name", "garden.md", "content", "Accepted topic")
			} else if name == "conversation_memory_write" {
				args = j.New("content", "Accepted working memory")
			}
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "accepted-local-test"))
			if err != nil {
				t.Fatal(err)
			}
			profile, err := x.profile("user-1")
			if err != nil {
				t.Fatal(err)
			}
			job, err := profile.Enqueue(j.New("name", name, "callId", "original", "args", args, "owner", j.New("userId", "user-1", "runId", "original", "profile", "chat", "sessionId", data.Get("sessionId"), "workspace", root), "resources", []any{}, "dependencies", []any{}))
			if err != nil {
				t.Fatal(err)
			}
			result, err := x.invokeTool(ctx, job)
			if err != nil || ctx.Err() == nil || objectValue(result).Get("ok") != true {
				t.Fatal("Cancellation discarded an accepted local write", string(j.Encode(result)), err, ctx.Err())
			}
			if name == "notify_user" {
				notices := 0
				for _, raw := range h.activity.recent("user-1", 0) {
					event := objectValue(raw)
					if event.Get("type") == "chat.read-state.updated" && objectValue(event.Get("event")).Get("sessionId") == "system_notifications" {
						notices++
					}
				}
				if notices != 1 {
					t.Fatal("Accepted notification did not publish exactly once", notices)
				}
			}
			if name == "subconscious_topics" && wakes() != 1 {
				t.Fatal("Accepted topic did not wake its native owner")
			}
			if name == "subconscious_topics" {
				bytes, err := os.ReadFile(filepath.Join(root, "subconscious-topics", "garden.md"))
				if err != nil || string(bytes) != "Accepted topic" {
					t.Fatal("Accepted topic changed", string(bytes), err)
				}
			}
		})
	}
}

func TestNativeExecutionKeepsAnAcceptedResultWhileItsReplyMirrorRecovers(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	root := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var lost atomic.Bool
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		j.Encode(args)
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && pending.Get("completed") != nil && lost.CompareAndSwap(false, true) {
			cancel()
			return nil, errors.New("reply mirror disconnected after the accepted write")
		}
		return j.New(), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "native-result-test"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "users/user-1/note")
	job, err := profile.Enqueue(j.New("name", "write_file", "callId", "mirror-recovery", "owner", j.New("userId", "user-1", "runId", "run", "profile", "playbooks", "workspace", filepath.Join(root, "users/user-1")), "args", j.New("path", path, "content", "Append once", "append", true), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	result, err := x.invokeTool(ctx, job)
	if err != nil || !lost.Load() || !strings.Contains(stringValue(result), "wrote") {
		t.Fatal("publication failure replaced an accepted outcome", result, err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "Append once" {
		t.Fatal("publication recovery repeated the write", string(data), err)
	}
}

func TestNativeExecutionAcknowledgesAFailedReceiptWithoutTreatingItsOutcomeAsAckFailure(t *testing.T) {
	var retired bool
	receipt := j.New("domain", "tool-invoke", "callId", "run:call", "user", "user-1", "toolInvocation", j.New("user", "user-1", "name", "read_file"), "completed", j.New("error", "Original tool failure"))
	h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if objectValue(args).Get("settled") == "run:call" {
			retired = true
		}
		if retired {
			return j.New("active", []any{}), nil
		}
		return j.New("active", []any{receipt}), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "ack-test"))
	if err != nil {
		t.Fatal(err)
	}
	job := j.New("name", "read_file", "callId", "call", "owner", j.New("userId", "user-1", "runId", "run"))
	if ready, err := x.acknowledgeTool(context.Background(), job); err != nil || !ready || !retired {
		t.Fatal("accepted failure was confused with failed acknowledgement", err, retired)
	}
}

func TestNativeExecutionWaitsForAuthorizationMetadataAndCanCancelItsRecovery(t *testing.T) {
	for _, scenario := range []string{"repair", "cancel", "revoke"} {
		t.Run(scenario, func(t *testing.T) {
			cancelled := scenario == "cancel"
			root := t.TempDir()
			app, _ := filepath.Abs("../../..")
			h := New(root, app, "user-1", func(context.Context, string, string, any) (any, error) { return j.New(), nil })
			t.Cleanup(h.Close)
			directory := filepath.Join(root, "users/user-1/chats")
			chat := j.New("metadata", j.New("format", 2, "id", "auth", "name", "Authorization", "name_source", "manual", "created_at", 1000, "updated_at", 1000, "agent_id", nil, "archived_at", nil, "meta", j.New("advanced_tools_enabled", true)), "messages", []any{})
			if _, err := conversations.Write(directory, chat, true, "", ""); err != nil {
				t.Fatal(err)
			}
			scope := j.New("profile", "chat", "sessionId", "auth", "settings", j.New())
			if failure := h.authorizeNativeTool(j.New("directory", directory, "userId", "user-1", "scope", scope, "name", "write_file")); failure != nil {
				t.Fatal(string(j.Encode(failure)))
			}
			x, err := h.executionOwner(context.Background(), j.New("executionHost", "auth-repair-test"))
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "recovered.txt")
			job := j.New("id", "original-job", "name", "write_file", "callId", "original-call", "args", j.New("path", path, "content", "Append once", "append", true), "owner", j.New("userId", "user-1", "sessionId", "auth", "runId", "original-run", "profile", "chat"))
			metadata := filepath.Join(directory, "auth.md")
			original, err := os.ReadFile(metadata)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(metadata, metadata+"-held"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Rename(metadata+"-held", metadata) })
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			completed, failed := make(chan any, 1), make(chan error, 1)
			go func() {
				result, err := x.invokeTool(ctx, job)
				if err != nil {
					failed <- err
				} else {
					completed <- result
				}
			}()
			select {
			case value := <-completed:
				t.Fatal("unavailable authorization was accepted", value)
			case err := <-failed:
				t.Fatal("authorization outage became a final failure", err)
			case <-time.After(75 * time.Millisecond):
			}
			if cancelled {
				cancel()
				select {
				case err := <-failed:
					if !errors.Is(err, context.Canceled) {
						t.Fatal("recovery lost the caller's cancellation", err)
					}
				case <-time.After(time.Second):
					t.Fatal("cancelled authorization recovery did not settle")
				}
			} else {
				if scenario == "revoke" {
					settings := j.New("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New("write_file", "deny")))))
					if reply := h.setting("user-1", "save-device", settings); reply.Get("error") != nil {
						t.Fatal(string(j.Encode(reply)))
					}
				}
				if err := os.Rename(metadata+"-held", metadata); err != nil {
					t.Fatal(err)
				}
				select {
				case result := <-completed:
					if scenario == "revoke" {
						t.Fatal("revoked permission was ignored after metadata recovery", result)
					}
				case err := <-failed:
					if scenario != "revoke" || !strings.Contains(err.Error(), "denied") {
						t.Fatal(err)
					}
				case <-ctx.Done():
					t.Fatal("authorization did not recover")
				}
			}
			data, err := os.ReadFile(path)
			if cancelled || scenario == "revoke" {
				if !os.IsNotExist(err) {
					t.Fatal("denied or cancelled recovery performed the write", string(data), err)
				}
			} else if err != nil || string(data) != "Append once" {
				t.Fatal("authorization repair lost or repeated the original effect", string(data), err)
			}
			if cancelled {
				if err := os.Rename(metadata+"-held", metadata); err != nil {
					t.Fatal(err)
				}
			}
			if restored, err := os.ReadFile(metadata); err != nil || !bytes.Equal(restored, original) {
				t.Fatal("authorization recovery rewrote its source metadata", err)
			}
		})
	}
}

func TestNativeExecutionKeepsAnInterruptedPendingObservationForRecovery(t *testing.T) {
	root := j.New("domain", "tool-invoke", "callId", "run:call", "user", "user-1", "toolInvocation", j.New("user", "user-1", "name", "mcp__sentinel__task_runs_enqueue"), "completed", j.New("result", "accepted"))
	poll := j.New("domain", "tool-invoke", "callId", "run:call:poll:remote", "user", "user-1", "toolInvocation", j.New("user", "user-1", "name", "mcp__sentinel__task_run_get"), "effect", j.New("kind", "mcp-connect"))
	retired := map[string]bool{}
	h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action != "domainObservations" {
			t.Fatalf("unexpected callback: %s", action)
		}
		if id := stringValue(objectValue(args).Get("settled")); id != "" {
			retired[id] = true
		}
		active := []any{}
		for _, receipt := range []*j.Object{root, poll} {
			if !retired[stringValue(receipt.Get("callId"))] {
				active = append(active, receipt)
			}
		}
		return j.New("active", active), nil
	})
	t.Cleanup(h.Close)
	x, err := h.executionOwner(context.Background(), j.New("executionHost", "ack-test"))
	if err != nil {
		t.Fatal(err)
	}
	job := j.New("name", "mcp__sentinel__task_runs_enqueue", "status", "pending", "callId", "call", "owner", j.New("userId", "user-1", "runId", "run"), "external", []any{j.New("kind", "sentinel_run", "id", "remote")})
	for range 2 {
		if ready, err := x.acknowledgeTool(context.Background(), job); err != nil || ready || len(retired) != 0 {
			t.Fatal("unfinished observation blocked settlement or lost its recovery receipts", ready, err, retired)
		}
	}
	poll.Del("effect")
	poll.Set("completed", j.New("result", "observed"))
	if ready, err := x.acknowledgeTool(context.Background(), job); err != nil || !ready || len(retired) != 2 {
		t.Fatal("recovered observation did not settle its original receipts", ready, err, retired)
	}
}
