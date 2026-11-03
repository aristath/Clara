package conversations

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func workflowTestJob(t *testing.T, root, call string) *Object {
	t.Helper()
	input := jobTestInput()
	input.Set("name", "repeat")
	input.Set("callId", call)
	input.Set("args", New("count", 1, "body", New("tool", "write_file", "args", New("path", "/fixture/out", "content", "Saved"))))
	input.Set("resources", []any{})
	job := obj(jobTestValue(t, root, "create", input))
	jobTestValue(t, root, "claim", job.Get("id"))
	jobTestValue(t, root, "pending", job.Get("id"), []any{New("kind", "workflow", "id", job.Get("id"))}, New("ok", true, "text", "Accepted"))
	return job
}
func TestWorkflowLatePollCannotAdmitAfterCanonicalCompletion(t *testing.T) {
	for _, status := range []string{"succeeded", "failed", "cancelled", "unknown"} {
		t.Run(status, func(t *testing.T) {
			root := jobTestRoot(t)
			job := workflowTestJob(t, root, "root")
			result := New("ok", status == "succeeded", "text", "Saved terminal outcome")
			jobTestValue(t, root, "finish", job.Get("id"), status, result)
			path, _ := Path(filepath.Join(filepath.Dir(root), "chats"), "chat")
			before, _ := os.ReadFile(path)
			plan := obj(jobTestValue(t, root, "workflowPlan", New("id", job.Get("id"), "userId", "user-1")))
			if string(Encode(plan.Get("result"))) != string(Encode(result)) {
				t.Fatal("late poll did not return the canonical outcome")
			}
			if len(arr(jobTestValue(t, root, "children", job.Get("id")))) != 0 {
				t.Fatal("late poll admitted another child")
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("late poll changed completed work")
			}
		})
	}
}
func TestWorkflowRejectsForeignAccountWithoutChangingState(t *testing.T) {
	root := jobTestRoot(t)
	job := workflowTestJob(t, root, "root")
	path, _ := Path(filepath.Join(filepath.Dir(root), "chats"), "chat")
	before, _ := os.ReadFile(path)
	reply, err := jobTestRequest(root, "workflowPlan", New("id", job.Get("id"), "userId", "another-user"))
	if err == nil && !strings.Contains(str(reply.Get("error")), "another account") {
		t.Fatal("foreign workflow was admitted")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("foreign observations changed accepted work")
	}
}
func TestWorkflowDamagedCheckpointDefersWhileHealthyWorkProgresses(t *testing.T) {
	root := jobTestRoot(t)
	job := workflowTestJob(t, root, "damaged")
	jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New("iterations/0/meta.json", false))
	path, _ := Path(filepath.Join(filepath.Dir(root), "chats"), "chat")
	before, _ := os.ReadFile(path)
	reply, err := jobTestRequest(root, "workflowPlan", New("id", job.Get("id")))
	if err == nil && !reply.Has("error") {
		t.Fatal("damaged checkpoint became empty work")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("damaged work was overwritten")
	}
	healthy := workflowTestJob(t, root, "healthy")
	jobTestValue(t, root, "workflowPlan", New("id", healthy.Get("id")))
	if len(arr(jobTestValue(t, root, "children", healthy.Get("id")))) != 1 {
		t.Fatal("unrelated workflow did not make progress")
	}
	value := jobTestValue(t, root, "readCheckpoint", job.Get("id"), "iterations/0/meta.json")
	if value != false {
		t.Fatal("healthy work replaced the damaged checkpoint")
	}
}

func TestWorkflowContradictoryOutcomeAndBrokenSequenceArePreserved(t *testing.T) {
	for _, field := range []string{"hasResult", "result", "updatedAt", "queueId", "index"} {
		t.Run(field, func(t *testing.T) {
			root := jobTestRoot(t)
			job := workflowTestJob(t, root, "root")
			meta := New("index", 0, "status", "succeeded", "hasResult", true, "updatedAt", 10000)
			result := any(New("ok", true, "text", "Saved"))
			index := float64(0)
			switch field {
			case "hasResult":
				meta.Set("hasResult", false)
			case "result":
				result = false
			case "updatedAt":
				meta.Set("updatedAt", "unknown")
			case "queueId":
				meta.Set("queueId", "unknown")
			case "index":
				index = 2
				meta.Set("index", index)
			}
			jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New(workflowCheckpoint(index, "meta"), meta, workflowCheckpoint(index, "result"), result))
			path, _ := Path(filepath.Join(filepath.Dir(root), "chats"), "chat")
			before, _ := os.ReadFile(path)
			reply, err := jobTestRequest(root, "workflowPlan", New("id", job.Get("id")))
			if err == nil && !reply.Has("error") {
				t.Fatal("damaged state became completed work")
			}
			after, _ := os.ReadFile(path)
			if string(before) != string(after) {
				t.Fatal("damaged state was overwritten")
			}
		})
	}
}
func TestWorkflowNormalizesUnderstoodCheckpointNumbers(t *testing.T) {
	root := jobTestRoot(t)
	job := workflowTestJob(t, root, "root")
	meta := New("index", "0", "status", "succeeded", "hasResult", true, "updatedAt", "10000", "queueId", "1")
	jobTestValue(t, root, "saveCheckpoint", job.Get("id"), New("iterations/0/meta.json", meta, "iterations/0/result.json", New("ok", true, "text", "Saved")))
	row := obj(arr(jobTestValue(t, root, "workflowStore", New("id", job.Get("id"), "command", "list", "limit", -1)))[0])
	if row.Get("index") != float64(0) || row.Get("updatedAt") != float64(10000) || row.Get("queueId") != float64(1) {
		t.Fatal("understood numbers not normalized")
	}
}
