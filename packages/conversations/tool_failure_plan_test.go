package conversations

import (
	"path/filepath"
	"testing"
)

func failurePlanFixture(t *testing.T) (string, *Object, string) {
	t.Helper()
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	jobTestValue(t, root, "finish", job.Get("id"), "failed", New("ok", false, "text", "Retained result"))
	q := toolResultFrame(root, "failure-plan").Merge(New("live", []any{New("userId", "user-1", "sessionId", "chat", "runId", "run", "run", nil, "history", nil)}, "runningSessions", []any{}, "unlocked", []any{}))
	return root, q, str(job.Get("id"))
}

func TestToolFailurePlanRequiresAvailableExactRunFacts(t *testing.T) {
	root, q, id := failurePlanFixture(t)
	q.Del("live")
	reply, err := jobTestRequest(root, "toolContext", q)
	if err != nil || obj(reply).Get("storage") != true {
		t.Fatalf("Missing liveness became absence: %s %v", Encode(reply), err)
	}
	if len(arr(jobTestValue(t, root, "failures", "chat"))) != 1 || obj(jobTestValue(t, root, "getResult", id)).Get("text") != "Retained result" {
		t.Fatal("Deferred eligibility lost its accepted work")
	}
}

func TestToolFailurePlanDoesNotResumeCancelledOrigins(t *testing.T) {
	for _, live := range []bool{true, false} {
		t.Run(map[bool]string{true: "live", false: "saved"}[live], func(t *testing.T) {
			root, q, id := failurePlanFixture(t)
			if live {
				q.Set("live", []any{New("userId", "user-1", "sessionId", "chat", "runId", "run", "run", New("status", "cancelled"), "history", nil)})
			} else {
				directory := filepath.Join(filepath.Dir(root), "chats")
				row, err := Read(directory, "chat")
				if err != nil {
					t.Fatal(err)
				}
				chat := obj(row.Get("chat"))
				chat.Ensure("state").Set("runs", New("run", chatRunRow("run", "chat", "Original", 1000, 1000).Merge(New("status", "cancelled"))))
				if _, err := Write(directory, chat, false, "", str(row.Get("fingerprint"))); err != nil {
					t.Fatal(err)
				}
				current, err := Read(directory, "chat")
				if err != nil {
					t.Fatal(err)
				}
				history := obj(obj(obj(current.Get("chat")).Get("state")).Get("runs")).Get("run")
				obj(arr(q.Get("live"))[0]).Set("history", history)
			}
			plans := arr(jobTestValue(t, root, "toolContext", q))
			if len(plans) != 0 || len(arr(jobTestValue(t, root, "failures", "chat"))) != 0 {
				t.Fatal("Cancelled work was resumed")
			}
			if obj(jobTestValue(t, root, "getResult", id)).Get("text") != "Retained result" {
				t.Fatal("Cancellation removed the canonical outcome")
			}
		})
	}
}

func TestToolFailurePlanGroupsContinuationAndDefersBusyChats(t *testing.T) {
	root, q, _ := failurePlanFixture(t)
	input := jobTestInput().Merge(New("callId", "same-context"))
	job := obj(jobTestValue(t, root, "create", input))
	jobTestValue(t, root, "finish", job.Get("id"), "failed", New("ok", false, "text", "Second output"))
	input = jobTestInput().Merge(New("callId", "different-context"))
	obj(input.Get("owner")).Set("continuation", New("agentId", "separate"))
	job = obj(jobTestValue(t, root, "create", input))
	jobTestValue(t, root, "finish", job.Get("id"), "failed", New("ok", false, "text", "Other context"))
	origins := arr(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("command", "failure-origins"))))
	if len(origins) != 1 || obj(origins[0]).Get("runId") != "run" || obj(origins[0]).Get("sessionId") != "chat" {
		t.Fatal("Shared failure origins requested repeated live/history reads")
	}
	plans := arr(jobTestValue(t, root, "toolContext", q))
	if len(plans) != 1 || len(arr(obj(plans[0]).Get("toolFailureIds"))) != 2 || obj(plans[0]).Get("sessionId") != "chat" {
		t.Fatalf("Mixed continuation owners: %s", Encode(plans))
	}
	q.Set("runningSessions", []any{"chat"})
	if len(arr(jobTestValue(t, root, "toolContext", q))) != 0 {
		t.Fatal("Busy chat received a competing continuation")
	}
	if len(arr(jobTestValue(t, root, "failures", "chat"))) != 3 {
		t.Fatal("Planning consumed pending events before admission")
	}
}
