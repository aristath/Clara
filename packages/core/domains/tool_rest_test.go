package domains

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRestToolMatchesActualPredecessorWithCanonicalSchedules(t *testing.T) {
	bytes, err := os.ReadFile("testdata/rest-tool-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	for _, v := range values(objectValue(decoded).Get("captures")) {
		row := objectValue(v)
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			root := t.TempDir()
			user := stringValue(row.Get("user"))
			effect := func(_ context.Context, action, who string, args any) (any, error) {
				if who != user {
					return nil, fmt.Errorf("Wrong user %s", who)
				}
				switch action {
				case "domainObservations":
					return nil, nil
				}
				return nil, fmt.Errorf("Unexpected callback %s", action)
			}
			h := New(root, app, user, effect)
			defer h.Close()
			h.liveRuns.Restore(objectValue(row.Get("run")).Copy().Merge(j.New("id", "cycle", "userId", user, "sessionId", objectValue(row.Get("context")).Get("sessionId"))))
			directory := filepath.Join(root, "users", user, "chats")
			local := func(fields *j.Object) any {
				reply := h.conversationToolCall(fields)
				if reply.Get("error") != nil {
					t.Fatal(string(j.Encode(reply)))
				}
				return reply.Get("result")
			}
			session := j.New("action", "session", "directory", directory, "kind", row.Get("kind"), "userId", user, "now", row.Get("now"))
			local(session.Copy().Merge(j.New("command", "prepare")))
			id := local(session.Copy().Merge(j.New("command", "ensure")))
			if id != objectValue(row.Get("context")).Get("sessionId") {
				t.Fatal("Wrong native scope", id)
			}
			schedule := j.New("action", "schedule", "directory", filepath.Join(root, "users", user), "scope", j.New("kind", row.Get("kind"), "userId", user))
			local(schedule.Copy().Merge(j.New("command", "begin", "runId", "cycle", "now", row.Get("now"))))
			args := objectValue(row.Get("args"))
			if row.Get("mode") == "registry" {
				prepared := h.toolRegistry(j.New("op", "prepare", "name", "autonomy_rest", "user", user, "args", args))
				if prepared.Get("error") != nil {
					t.Fatal(string(j.Encode(prepared)))
				}
				args = objectValue(prepared.Get("result"))
			}
			frame := j.New("op", "autonomy_rest", "args", args, "context", row.Get("context"), "directory", directory, "now", row.Get("now"), "callId", row.Get("label"), "toolInvocation", j.New("name", "autonomy_rest", "user", user))
			prepared := h.beginRestTool(context.Background(), frame)
			completed := invokeUntilCompleted(t, h, context.Background(), user, "autonomy_rest", nil, j.New("next", prepared.Get("next")))
			expected := objectValue(row.Get("expected"))
			if completed.Get("error") != expected.Get("error") || !j.DeepEqual(completed.Get("result"), expected.Get("result")) {
				t.Fatalf("Native %s; predecessor %s", j.Encode(completed), j.Encode(expected))
			}
			state := objectValue(local(schedule.Copy().Merge(j.New("command", "read"))))
			requests := values(objectValue(state.Get("cycle")).Get("requests"))
			if len(requests) != 1 || objectValue(requests[0]).Get("minutes") != objectValue(objectValue(expected.Get("result")).Get("data")).Get("minutes") {
				t.Fatal("Canonical rest request lost", string(j.Encode(state)))
			}
			// A completed invocation must not enter or alter a newer cycle on replay.
			local(schedule.Copy().Merge(j.New("command", "complete", "now", float64(1700000060000), "intervalMs", float64(1000))))
			local(schedule.Copy().Merge(j.New("command", "begin", "runId", "new-cycle", "now", float64(1700000061000))))
			replay := h.InvokeTool(context.Background(), user, "autonomy_rest", nil, j.New("next", completed.Get("next")))
			state = objectValue(local(schedule.Copy().Merge(j.New("command", "read"))))
			if !j.DeepEqual(replay.Get("result"), completed.Get("result")) || len(values(objectValue(state.Get("cycle")).Get("requests"))) != 0 {
				t.Fatal("Rest replay changed newer work", string(j.Encode(replay)), string(j.Encode(state)))
			}
		})
	}
}

func TestRestToolDoesNotInterpretUnavailableLiveRunAsAbsence(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", func(_ context.Context, action string, _ string, _ any) (any, error) {
		if action == "domainObservations" {
			return nil, errors.New("native observation unavailable")
		}
		return nil, fmt.Errorf("Unexpected callback %s", action)
	})
	defer h.Close()
	reply := h.beginRestTool(context.Background(), j.New("op", "autonomy_rest", "args", j.New("minutes", 0), "context", j.New("sessionId", "held-session", "invocationId", "rest-call"), "directory", filepath.Join(root, "users/user-1/chats"), "callId", "unavailable-rest", "toolInvocation", j.New("user", "user-1", "name", "autonomy_rest")))
	if reply.Get("error") != "native observation unavailable" || objectValue(reply.Get("next")).Get("stage") != "rest-prepare" || objectValue(reply.Get("next")).Get("completed") != nil {
		t.Fatal("Missing snapshot became a terminal absence", string(j.Encode(reply)))
	}
	if _, err := os.Stat(filepath.Join(root, "users", "user-1", "autonomy")); !os.IsNotExist(err) {
		t.Fatal("Unavailable run changed schedule", err)
	}
}
