package playbooks

import (
	"errors"
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func manualConflict(message string) *Object { return j.New("status", 409, "error", message) }

// Manual admission and queue creation use the existing atomic runtime writer.
// Reattaching to an accepted identity never creates another run or work item.
func (f *Files) admitManualExecution(input *Object, now float64) (any, error) {
	run := object(input.Get("run"))
	id, book := text(run.Get("id")), text(run.Get("playbookId"))
	if id == "" {
		return nil, errors.New("Accepted playbook run identity is required")
	}
	value, err := f.getRun(id)
	if err != nil {
		return nil, err
	}
	if existing := object(value); existing != nil {
		if existing.Get("playbookId") != run.Get("playbookId") || existing.Get("runAsUserId") != run.Get("runAsUserId") ||
			existing.Get("triggeringUserId") != run.Get("triggeringUserId") ||
			string(j.Encode(existing.Get("inputs"))) != string(j.Encode(coalesce(run.Get("inputs"), j.New()))) ||
			input.Get("explicitReasoning") == true && existing.Get("reasoningEffort") != run.Get("reasoningEffort") {
			return manualConflict("Accepted playbook run identity conflicts with this request"), nil
		}
		return j.New("playbookRunId", id, "existing", true), nil
	}
	if input.Get("queue") != true {
		if active := object(input.Get("activeRun")); active != nil {
			title := ""
			if truthy(active.Get("title")) {
				title = " (" + text(active.Get("title")) + ")"
			}
			return manualConflict(fmt.Sprintf("Playbook \"%s\" is already running from %s%s", book, text(active.Get("source")), title)), nil
		}
		work, err := f.findActive("playbookId", book)
		if err != nil {
			return nil, err
		}
		if active := object(work); active != nil {
			return manualConflict(fmt.Sprintf("Playbook \"%s\" already has active work item \"%s\" (%s)", book, text(active.Get("id")), text(active.Get("status")))), nil
		}
	}
	if _, err := f.createRun(run, now); err != nil {
		return nil, err
	}
	_, err = f.enqueue(j.New("id", id, "scheduleId", "playbook:"+book+":manual", "playbookId", book,
		"runAsUserId", run.Get("runAsUserId"), "title", run.Get("title"), "inputs", run.Get("inputs"),
		"reasoningEffort", run.Get("reasoningEffort"), "eligibleAt", now), now)
	if err != nil {
		return nil, err
	}
	return j.New("playbookRunId", id, "existing", false), nil
}

func (f *Files) cancelQueuedManualExecution(input *Object, now float64) (any, error) {
	book, id := text(input.Get("playbookId")), text(input.Get("runId"))
	var work any
	var err error
	if id != "" {
		run, err := f.getRun(id)
		if err != nil || object(run).Get("playbookId") != book {
			return false, err
		}
		work, err = f.getWork(id)
	} else {
		work, err = f.findActive("playbookId", book)
	}
	if err != nil || object(work).Get("status") != "queued" {
		return false, err
	}
	id = text(object(work).Get("id"))
	const reason = "Manual playbook run cancelled before start"
	finished, err := f.finish(id, "cancelled", reason, now)
	if err != nil || finished == nil {
		return false, err
	}
	_, err = f.updateRun(id, j.New("status", "cancelled", "completedAt", now, "error", reason), now)
	return true, err
}
