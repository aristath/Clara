package playbooks

import (
	"fmt"
	"os"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Resume uses one owner snapshot. A missing output never authorizes replay.
func (f *Files) executionResume(runID string, metadata *Object, checkpointDirectory string) (any, error) {
	steps, err := f.listSteps(runID)
	if err != nil {
		return nil, err
	}
	interrupted := []any{}
	for _, value := range steps {
		step := object(value)
		if step.Get("status") != "interrupted" {
			continue
		}
		id := text(step.Get("stepId"))
		m := object(metadata.Get(id[strings.LastIndex(id, "/")+1:]))
		policy := coalesce(m.Get("resumePolicy"), step.Get("resumePolicy"))
		uncertainShell := coalesce(m.Get("stepType"), step.Get("stepType")) == "shell" && policy != "idempotent"
		if uncertainShell && policy != "non_resumable" && checkpointDirectory != "" {
			at := strings.LastIndex(id, "/")
			loopPath := ""
			if at >= 0 {
				loopPath = id[:at]
			}
			path := executionCheckpointPath(checkpointDirectory, runID, id[at+1:], loopPath)
			value, err := runStateRequest(j.New("op", "read", "path", path, "required", true))
			if err != nil && !os.IsNotExist(err) {
				return nil, storageError("Playbook action checkpoint is unavailable: "+path, err)
			}
			if err == nil {
				_, completed := object(value).Get("call:0").(string)
				uncertainShell = !completed && len(object(value).Keys()) > 0
			}
		}
		if policy == "non_resumable" || uncertainShell {
			reason := "has no confirmed result and is not explicitly idempotent; inspect its outcome before resuming"
			if policy == "non_resumable" {
				reason = "is marked non_resumable"
			}
			return nil, fmt.Errorf(`Cannot resume playbook run %s: interrupted step "%s" %s`, runID, id, reason)
		}
		interrupted = append(interrupted, id)
	}
	outputs := j.New()
	for _, value := range steps {
		step := object(value)
		if step.Get("status") != "succeeded" {
			continue
		}
		id := text(step.Get("stepId"))
		output, err := f.stepOutput(runID, id)
		if err != nil {
			return nil, err
		}
		if output == nil {
			return nil, fmt.Errorf(`Cannot resume playbook run %s: completed step "%s" has no durable output event`, runID, id)
		}
		outputs.Set(id, output)
	}
	if len(outputs.Keys()) == 0 && len(interrupted) == 0 {
		return nil, nil
	}
	return j.New("outputs", outputs, "interrupted", interrupted), nil
}
