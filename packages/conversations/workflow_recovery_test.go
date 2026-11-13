package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestWorkflowWorkerRepairsLostLinksAndUnavailableCompletionWithoutReadmission(t *testing.T) {
	root := jobTestRoot(t)
	job := workflowContractJob(t, root, "spawn_clara_agent", New("prompt", "Literal {{item}}", "reasoning_effort", "medium", "system_prompt", "WORKER_MARKER"))
	guard := New("directories", New(), "files", New())
	poll := func() *Object {
		t.Helper()
		reply, err := runJobRequest(New("root", root, "method", "workflowPlan", "args", []any{New("id", job.Get("id"), "userId", "user-1")}, "now", 1700000000000, "retained", []any{}, "guard", guard))
		if err != nil {
			t.Fatal(err)
		}
		guard = obj(obj(reply).Get("guard"))
		return obj(reply)
	}
	if reply := poll(); reply.Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	row := obj(workflowContractRows(t, root, job)[0])
	chats := filepath.Join(filepath.Dir(root), "chats")
	path, err := Path(chats, str(row.Get("sessionId")))
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	document, err := Read(chats, str(row.Get("sessionId")))
	if err != nil {
		t.Fatal(err)
	}
	meta := obj(obj(obj(document.Get("chat")).Get("metadata")).Get("meta"))
	if meta.Get("reasoning_effort") != "medium" || obj(meta.Get("system")).Get("systemPrompt") != "WORKER_MARKER" || obj(meta.Get("system")).Get("ownerUserId") != "user-1" {
		t.Fatal("worker scope or reasoning was lost", string(Encode(meta)))
	}
	jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New("iterations/0/meta.json", New("index", 0, "status", "queued", "hasResult", false, "updatedAt", 1700000000000)))
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "close")
	if reply := poll(); reply.Get("storage") != true || !strings.Contains(str(reply.Get("error")), "Accepted worker conversation is unavailable") {
		t.Fatal("lost accepted worker was recreated", string(Encode(reply)))
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("unavailable worker became fresh state", err)
	}
	if err := os.WriteFile(path, source, 0600); err != nil {
		t.Fatal(err)
	}
	if reply := poll(); reply.Has("error") {
		t.Fatal(string(Encode(reply)))
	}
	relinked := obj(workflowContractRows(t, root, job)[0])
	if relinked.Get("sessionId") != row.Get("sessionId") || relinked.Get("queueId") != row.Get("queueId") {
		t.Fatal("repair admitted a second worker", string(Encode(relinked)))
	}
	claim := obj(obj(jobTestValue(t, root, "queuePlan", New("sessionId", row.Get("sessionId"), "privateEnabled", true))).Get("run"))
	c := autonomyClient{t: t, guard: guard}
	created := obj(c.ok("chatRun", New("command", "create", "userId", "user-1", "directory", chats, "sessionId", row.Get("sessionId"), "runId", claim.Get("runId"), "now", 1700000000000)))
	c.ok("chatRun", New("command", "finish", "directory", chats, "sessionId", row.Get("sessionId"), "runId", claim.Get("runId"), "rootMessageId", created.Get("messageId"), "messageId", created.Get("messageId"), "messageCreatedAt", created.Get("createdAt"), "contentHash", created.Get("contentHash"), "events", []any{New("type", "text", "text", "<think>private</think>```json\n{\"done\":true}\n```")}, "status", "done", "now", 1700000000001))
	c.ok("queue", New("command", "finish", "directory", chats, "id", row.Get("queueId"), "runId", claim.Get("runId"), "status", "done"))
	guard = c.guard
	document, err = Read(chats, str(row.Get("sessionId")))
	if err != nil {
		t.Fatal(err)
	}
	chat := obj(document.Get("chat"))
	runs := obj(chat.Get("state")).Get("runs")
	obj(chat.Get("state")).Set("runs", New())
	if _, err = Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	damaged, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if reply := poll(); reply.Get("storage") != true || !strings.Contains(str(reply.Get("error")), "completion record is unavailable") {
		t.Fatal("missing completion became a result", string(Encode(reply)))
	}
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(damaged) {
		t.Fatal("failed observation changed worker history", err)
	}
	document, err = Read(chats, str(row.Get("sessionId")))
	if err != nil {
		t.Fatal(err)
	}
	chat = obj(document.Get("chat"))
	obj(chat.Get("state")).Set("runs", runs)
	if _, err = Write(chats, chat, false, "", str(document.Get("fingerprint"))); err != nil {
		t.Fatal(err)
	}
	jobTestValue(t, root, "close")
	reply := poll()
	result := obj(obj(reply.Get("value")).Get("result"))
	if reply.Has("error") || result.Get("ok") != true || !j.DeepEqual(obj(result.Get("data")).Get("json"), New("done", true)) || strings.Contains(str(result.Get("text")), "private") {
		t.Fatal("repair lost exact worker result", string(Encode(reply)))
	}
	if len(workflowContractRows(t, root, job)) != 1 {
		t.Fatal("repair added another iteration")
	}
}

func TestWorkflowDelayAndCancellationPreserveAcceptedChildren(t *testing.T) {
	root := jobTestRoot(t)
	job := workflowContractJob(t, root, "repeat", New("count", 2, "interval_seconds", "10", "body", New("tool", "fixture")))
	workflowContractPlan(t, root, job)
	row := obj(workflowContractRows(t, root, job)[0])
	jobTestValue(t, root, "finish", row.Get("childId"), "succeeded", New("ok", true, "text", "Completed"))
	workflowContractPlan(t, root, job)
	for _, now := range []float64{1700000009999, 1700000010000} {
		jobTestValue(t, root, "close")
		reply, err := runJobRequest(New("root", root, "method", "workflowPlan", "args", []any{New("id", job.Get("id"))}, "now", now, "retained", []any{}))
		if err != nil || obj(reply).Has("error") {
			t.Fatal(reply, err)
		}
		expected := 1
		if now == 1700000010000 {
			expected = 2
		}
		if len(workflowContractRows(t, root, job)) != expected {
			t.Fatal("repeat delay did not survive reopen", now)
		}
	}
	rows := workflowContractRows(t, root, job)
	child := obj(rows[1]).Get("childId")
	jobTestValue(t, root, "requestCancellation", job.Get("id"))
	if result := workflowContractPlan(t, root, job).Get("result"); obj(result) != nil {
		t.Fatal("cancellation discarded an in-flight outcome")
	}
	jobTestValue(t, root, "finish", child, "succeeded", New("ok", true, "text", "Accepted before cancellation"))
	result := obj(workflowContractPlan(t, root, job).Get("result"))
	if result.Get("ok") != false || obj(result.Get("data")).Get("cancelled") != true || len(workflowContractRows(t, root, job)) != 2 {
		t.Fatal("cancellation lost accepted output or admitted more work", string(Encode(result)))
	}
}

func TestWorkflowEmptySkippedAndRejectedAdmissionsDoNotInventExecutions(t *testing.T) {
	for _, mode := range []string{"empty", "missing-input", "ancestor", "cancel-queued", "early-failure"} {
		t.Run(mode, func(t *testing.T) {
			root := jobTestRoot(t)
			name := "foreach"
			args := New("items", []any{}, "body", New("tool", "fixture"))
			switch mode {
			case "missing-input":
				args = New("items", []any{1, 2, 3}, "concurrency", 3, "body", New("tool", "fixture", "args", New("value", New("$loop", "item.missing"))))
			case "ancestor", "cancel-queued":
				name, args = "repeat", New("count", 1, "body", New("tool", "fixture"))
			case "early-failure":
				name, args = "repeat", New("until", New("path", "data.done", "equals", true), "max_iterations", 5, "body", New("tool", "fixture"))
			}
			job := workflowContractJob(t, root, name, args)
			if mode == "ancestor" {
				obj(args.Get("body")).Set("args", New("_execution", New("depends_on", []any{job.Get("id")})))
				jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New("args.json", args))
			}
			if mode == "cancel-queued" {
				jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New("iterations/0/meta.json", New("index", 0, "status", "queued", "hasResult", false, "updatedAt", 1700000000000)))
				jobTestValue(t, root, "requestCancellation", job.Get("id"))
			}
			plan := workflowContractPlan(t, root, job)
			if mode == "early-failure" {
				rows := workflowContractRows(t, root, job)
				jobTestValue(t, root, "finish", obj(rows[0]).Get("childId"), "failed", New("ok", false, "text", "First iteration failed"))
			}
			if obj(plan.Get("result")) == nil {
				plan = workflowContractPlan(t, root, job)
			}
			result := obj(plan.Get("result"))
			rows := workflowContractRows(t, root, job)
			children := arr(jobTestValue(t, root, "children", job.Get("id")))
			if mode == "empty" {
				if result.Get("ok") != true || len(rows) != 0 || len(children) != 0 || obj(result.Get("data")).Get("completed") != float64(0) {
					t.Fatal("empty loop admitted work", string(Encode(plan)))
				}
				return
			}
			if result.Get("ok") != false {
				t.Fatal("rejected work became success", string(Encode(plan)))
			}
			switch mode {
			case "missing-input":
				if len(children) != 0 || len(rows) != 3 || obj(result.Get("data")).Get("completed") != float64(1) || obj(result.Get("data")).Get("failed") != float64(1) || obj(rows[1]).Get("status") != "cancelled" || obj(obj(obj(rows[1]).Get("result")).Get("data")).Get("skipped") != true {
					t.Fatal("unstarted work was counted as attempted failure", string(Encode(plan)), string(Encode(rows)))
				}
			case "ancestor":
				if len(children) != 0 || !strings.Contains(str(obj(obj(rows[0]).Get("result")).Get("text")), "ancestor") {
					t.Fatal("ancestor dependency trapped a child", string(Encode(rows)))
				}
			case "cancel-queued":
				if len(children) != 0 || len(rows) != 1 || obj(rows[0]).Get("status") != "cancelled" || obj(obj(obj(rows[0]).Get("result")).Get("data")).Get("skipped") != true {
					t.Fatal("cancelled checkpoint admitted work", string(Encode(rows)))
				}
			case "early-failure":
				if result.Get("text") != "Loop completed with unsuccessful iterations." || len(rows) != 1 {
					t.Fatal("early failure claimed exhaustion or admitted more work", string(Encode(plan)))
				}
			}
		})
	}
}
