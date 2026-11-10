package playbooks

import (
	"fmt"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Queued-run admission and definition checks share the existing record owner.
func (f *Files) prepareQueuedExecution(id string, definition *Object, model any, now float64) (any, error) {
	value, err := f.getWork(id)
	if err != nil || value == nil {
		return nil, err
	}
	item := object(value)
	if definition == nil || !truthy(model) {
		status, message := "cancelled", "Playbook is no longer runnable"
		if definition != nil {
			status = "error"
			message = fmt.Sprintf("Queued playbook %s skipped because no default model is configured", text(definition.Get("name")))
		}
		if _, err := f.finish(id, status, message, now); err != nil {
			return nil, err
		}
		return j.New("error", message), nil
	}
	existing, err := f.getRun(id)
	if err != nil {
		return nil, err
	}
	run := object(existing)
	history := truthy(run.Get("startedAt"))
	if run != nil && !history {
		steps, err := f.listSteps(id)
		if err != nil {
			return nil, err
		}
		history = len(steps) > 0
	}
	hash := definition.Get("hash")
	if run != nil && history && run.Get("playbookHash") != hash {
		message := "Playbook definition changed since this run started; cannot resume automatically"
		if !truthy(run.Get("playbookHash")) {
			message = "Playbook definition hash was not recorded before this run started; cannot resume automatically"
		}
		if _, err := f.updateRun(id, j.New("status", "failed", "currentStepId", nil, "completedAt", now, "error", message), now); err != nil {
			return nil, err
		}
		if _, err := f.finish(id, "error", message, now); err != nil {
			return nil, err
		}
		return j.New("error", message), nil
	}
	title := coalesce(item.Get("title"), definition.Get("name"))
	if run != nil {
		patch := j.New("title", title, "error", nil)
		if !history {
			patch.Set("playbookHash", hash)
			patch.Set("reasoningEffort", item.Get("reasoningEffort"))
		}
		value, err = f.updateRun(id, patch, now)
	} else {
		schedule := text(item.Get("scheduleId"))
		mode := "queued"
		var triggeringUser any
		if strings.HasPrefix(schedule, "playbook:") && strings.HasSuffix(schedule, ":manual") {
			mode = "manual"
			triggeringUser = item.Get("runAsUserId")
		}
		value, err = f.createRun(j.New("id", id, "playbookId", definition.Get("id"), "playbookHash", hash, "reasoningEffort", item.Get("reasoningEffort"), "mode", mode, "triggeringUserId", triggeringUser, "runAsUserId", item.Get("runAsUserId"), "title", title, "inputs", item.Get("inputs"), "workItemId", id), now)
	}
	return j.New("run", value), err
}

func (f *Files) finishQueuedExecution(id, status string, now float64) (any, error) {
	value, err := f.getRun(id)
	if err != nil {
		return nil, err
	}
	cause := object(value).Get("error")
	if cause == nil {
		switch status {
		case "cancelled":
			cause = "Queued run cancelled"
		case "error":
			cause = "Queued run failed"
		}
	}
	return f.finish(id, status, cause, now)
}

// A lost physical VM cannot be resumed by evaluating its source again. Retain
// completed output/checkpoints and make uncertainty explicit in existing records.
// Replaying this local publication never changes a confirmed terminal result.
func (f *Files) interruptQueuedExecution(id, message string, now float64) (any, error) {
	value, err := f.getRun(id)
	if err != nil {
		return nil, err
	}
	run := object(value)
	if run == nil {
		return nil, storageError("Accepted playbook run is unavailable: "+id, nil)
	}
	if !terminalRun(text(run.Get("status"))) {
		steps, err := f.listSteps(id)
		if err != nil {
			return nil, err
		}
		value, err = f.updateRun(id, j.New("status", "interrupted", "currentStepId", nil, "completedAt", now, "error", message), now)
		if err != nil {
			return nil, err
		}
		run = object(value)
		for _, value := range steps {
			step := object(value)
			if includes(text(step.Get("status")), "pending", "running", "waiting") {
				if _, err := f.upsertStep(step.Copy().Merge(j.New("status", "interrupted", "completedAt", now, "error", message)), now); err != nil {
					return nil, err
				}
			}
		}
		if err := f.appendEvent(id, "run_error", j.New("type", "error", "error", message), nil, now); err != nil {
			return nil, err
		}
	}
	if _, err := f.finish(id, completionStatus(text(run.Get("status"))), run.Get("error"), now); err != nil {
		return nil, err
	}
	return run, nil
}
