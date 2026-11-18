package playbooks

import (
	"path/filepath"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func manualRuntime(t *testing.T) (*Runtime, func(string, ...any) any) {
	t.Helper()
	r := NewRuntime(filepath.Join(t.TempDir(), "runtime"))
	t.Cleanup(func() {
		if err := r.Close(); err != nil {
			t.Error(err)
		}
	})
	return r, func(method string, args ...any) any {
		t.Helper()
		publication, err := r.Prepare(j.New("method", method, "args", args))
		if err == nil {
			err = r.Commit(publication)
		}
		if err != nil {
			t.Fatal(method, err)
		}
		return publication.Value[0]
	}
}

func manualAdmission(id string) *Object {
	return j.New("run", j.New("id", id, "playbookId", "daily", "playbookHash", "original", "mode", "manual", "triggeringUserId", "user-1", "runAsUserId", "user-1",
		"title", "Daily", "status", "queued", "inputs", j.New("sources", []any{j.New("session_id", "chat", "message_id", float64(7))}), "reasoningEffort", "medium", "workItemId", id))
}

func TestManualAdmissionRetainsIdentityAndOneAtomicQueueItem(t *testing.T) {
	r, call := manualRuntime(t)
	input := manualAdmission("accepted-job")
	if result := object(call("admitManualExecution", input)); result.Get("playbookRunId") != "accepted-job" || result.Get("existing") != false {
		t.Fatal(result)
	}
	if result := object(call("admitManualExecution", input)); result.Get("playbookRunId") != "accepted-job" || result.Get("existing") != true {
		t.Fatal(result)
	}
	items, err := r.Read("listWorkItems")
	if err != nil || len(array(items)) != 1 {
		t.Fatal("accepted attachment enqueued another action", err, items)
	}
	work := object(array(items)[0])
	if work.Get("scheduleId") != "playbook:daily:manual" || work.Get("runAsUserId") != "user-1" || !j.DeepEqual(work.Get("inputs"), object(input.Get("run")).Get("inputs")) {
		t.Fatal(work)
	}
	for _, field := range []string{"playbookId", "runAsUserId", "triggeringUserId", "inputs", "reasoningEffort"} {
		changed := cloneObject(input)
		object(changed.Get("run")).Set(field, "different")
		if field == "reasoningEffort" {
			changed.Set("explicitReasoning", true)
		}
		result := object(call("admitManualExecution", changed))
		if result.Get("error") != "Accepted playbook run identity conflicts with this request" || number(result.Get("status")) != 409 {
			t.Fatal("accepted identity was replaced", field, result)
		}
	}
}

func TestManualAdmissionRejectsActiveWorkButAllowsExplicitQueueing(t *testing.T) {
	_, call := manualRuntime(t)
	call("admitManualExecution", manualAdmission("older"))
	blocked := object(call("admitManualExecution", manualAdmission("newer")))
	if blocked.Get("error") != "Playbook \"daily\" already has active work item \"older\" (queued)" {
		t.Fatal(blocked)
	}
	queued := manualAdmission("newer")
	queued.Set("queue", true)
	if result := object(call("admitManualExecution", queued)); result.Get("playbookRunId") != "newer" {
		t.Fatal(result)
	}
	active := manualAdmission("hooked")
	active.Set("activeRun", j.New("source", "hook", "title", "Accepted hook", "runId", "live"))
	if result := object(call("admitManualExecution", active)); result.Get("error") != "Playbook \"daily\" is already running from hook (Accepted hook)" {
		t.Fatal(result)
	}
}

func TestQueuedManualCancellationTargetsOnlyTheSelectedQueuedRun(t *testing.T) {
	r, call := manualRuntime(t)
	call("admitManualExecution", manualAdmission("older"))
	newer := manualAdmission("newer")
	newer.Set("queue", true)
	call("admitManualExecution", newer)
	if call("cancelQueuedManualExecution", j.New("playbookId", "another", "runId", "older")) != false {
		t.Fatal("cancel crossed playbook identity")
	}
	if call("cancelQueuedManualExecution", j.New("playbookId", "daily", "runId", "older"), float64(1000)) != true {
		t.Fatal("selected queued run did not cancel")
	}
	old, err := r.Read("getPlaybookRun", "older")
	if err != nil || object(old).Get("status") != "cancelled" || object(old).Get("error") != "Manual playbook run cancelled before start" {
		t.Fatal(err, old)
	}
	current, err := r.Read("getWorkItem", "newer")
	if err != nil || object(current).Get("status") != "queued" {
		t.Fatal("cancelled a replacement", err, current)
	}
	call("claimQueuedExecution")
	if call("cancelQueuedManualExecution", j.New("playbookId", "daily", "runId", "newer")) != false {
		t.Fatal("claimed work was cancelled as queued metadata")
	}
}
