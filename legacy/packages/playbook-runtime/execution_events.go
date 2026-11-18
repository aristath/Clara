package playbooks

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
)

func executionMetadata(steps []any) *Object {
	out := j.New()
	var walk func([]any)
	walk = func(steps []any) {
		for _, value := range steps {
			step := object(value)
			kind := text(step.Get("type"))
			out.Set(text(step.Get("id")), j.New("stepType", kind, "timeoutSeconds", coalesce(step.Get("timeout"), nil), "requiresLlm", includes(kind, "prompt", "magi", "condition", "until"), "resumePolicy", coalesce(step.Get("resumePolicy"), "auto"), "idempotencyKey", coalesce(step.Get("idempotencyKey"), nil)))
			if kind == "condition" {
				walk(array(step.Get("yes")))
				walk(array(step.Get("no")))
			}
			if kind == "loop" || kind == "until" {
				walk(array(step.Get("body")))
			}
		}
	}
	walk(steps)
	return out
}

// Each non-token event and its run/step transitions share the owner's existing
// transaction. The host retains publication until the event is acknowledged.
func (f *Files) executionEvent(runID string, event, metadata *Object, effort any, interrupted bool, now float64) (any, error) {
	var key any
	id, hasID := event.Get("id").(string)
	if hasID {
		key = id
		if path := text(event.Get("loopPath")); path != "" {
			key = path + "/" + id
		}
	}
	kind := text(event.Get("type"))
	if err := f.appendEvent(runID, kind, event, key, now); err != nil {
		return nil, err
	}
	var patch *Object
	var status string
	stepPatch := j.New()
	switch kind {
	case "node:start":
		patch = j.New("reasoningEffort", effort, "status", "running", "currentStepId", key)
		status = "running"
		stepPatch = j.New("startedAt", now, "completedAt", nil, "error", nil)
	case "node:waiting":
		patch = j.New("status", "waiting", "currentStepId", key)
		status = "waiting"
		stepPatch = j.New("requiresLlm", true, "waitedForIdle", true)
	case "node:complete":
		patch = j.New("reasoningEffort", effort, "status", "running", "currentStepId", nil)
		status = "succeeded"
		stepPatch = j.New("completedAt", now, "error", nil)
	case "node:skip":
		status = "skipped"
		stepPatch = j.New("completedAt", now, "error", nil)
	case "node:error":
		status = "failed"
		if interrupted {
			status = "interrupted"
		}
		stepPatch = j.New("completedAt", now, "error", event.Get("error"))
	}
	if patch != nil {
		if _, err := f.updateRun(runID, patch, now); err != nil {
			return nil, err
		}
	}
	if key != nil && status != "" {
		m := object(metadata.Get(id))
		input := j.New("runId", runID, "stepId", key, "stepType", coalesce(m.Get("stepType"), "unknown"), "status", status, "timeoutSeconds", m.Get("timeoutSeconds"), "requiresLlm", coalesce(m.Get("requiresLlm"), false), "resumePolicy", coalesce(m.Get("resumePolicy"), "auto"), "idempotencyKey", m.Get("idempotencyKey")).Merge(stepPatch)
		if _, err := f.upsertStep(input, now); err != nil {
			return nil, err
		}
	}
	if kind == "node:error" {
		return fmt.Sprintf(`Step "%s" failed: %s`, text(event.Get("label")), text(event.Get("error"))), nil
	}
	return nil, nil
}
