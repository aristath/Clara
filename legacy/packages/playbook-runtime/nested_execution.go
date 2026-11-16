package playbooks

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func nestedInvocation(parent, call, playbook string, stack []any) (string, error) {
	ancestry := []string{}
	recursive := false
	for _, value := range stack {
		ancestry = append(ancestry, text(value))
		recursive = recursive || value == playbook
	}
	if recursive {
		return "", fmt.Errorf("Recursive playbook call: %s", strings.Join(append(ancestry, playbook), " -> "))
	}
	bytes := sha256.Sum256([]byte(parent + ":" + call))
	bytes[6] = (bytes[6] & 15) | 80
	bytes[8] = (bytes[8] & 63) | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", bytes[:4], bytes[4:6], bytes[6:8], bytes[8:10], bytes[10:16]), nil
}

// The child's binding and parent link are published together by the same owner.
func (f *Files) prepareNestedExecution(input *Object, now float64) (any, error) {
	id := text(input.Get("id"))
	value, err := f.getRun(id)
	if err != nil {
		return nil, err
	}
	existing := object(value)
	if existing != nil {
		for _, field := range []string{"playbookId", "playbookHash", "runAsUserId", "reasoningEffort"} {
			if existing.Get(field) != input.Get(field) {
				return nil, errors.New("Nested playbook definition, inputs, reasoning level, or execution user changed; cannot resume")
			}
		}
		if string(j.Encode(existing.Get("inputs"))) != string(j.Encode(input.Get("inputs"))) {
			return nil, errors.New("Nested playbook definition, inputs, reasoning level, or execution user changed; cannot resume")
		}
	} else {
		if _, err := f.createRun(input, now); err != nil {
			return nil, err
		}
		if scope := object(input.Get("permissionScope")); scope != nil {
			payload := j.New("profile", scope.Get("profile"))
			if scope.Has("sessionId") {
				payload.Set("sessionId", scope.Get("sessionId"))
			}
			if err := f.appendEvent(id, "permission_scope", payload, nil, now); err != nil {
				return nil, err
			}
		}
		if job := text(input.Get("toolJobId")); job != "" {
			if err := f.appendEvent(id, "tool_origin", j.New("jobId", job), nil, now); err != nil {
				return nil, err
			}
		}
		if err := f.appendEvent(text(input.Get("parentRunId")), "child_run", j.New("runId", id, "playbookId", input.Get("playbookId"), "callId", input.Get("callId")), nil, now); err != nil {
			return nil, err
		}
	}
	switch text(existing.Get("status")) {
	case "succeeded":
		output, err := f.runOutput(id)
		if err != nil {
			return nil, err
		}
		if output == nil {
			return nil, fmt.Errorf(`Nested playbook "%s" has no completed output`, text(input.Get("playbookId")))
		}
		return j.New("output", object(output).Get("output")), nil
	case "failed", "cancelled":
		return nil, errors.New(text(coalesce(existing.Get("error"), fmt.Sprintf(`Nested playbook "%s" %s`, text(input.Get("playbookId")), text(existing.Get("status"))))))
	}
	return j.New(), nil
}
