package playbooks

import (
	"crypto/sha256"
	"fmt"
	"path/filepath"

	j "github.com/aristath/go-storage/jsonvalue"
)

func checkpointName(run string, step, path any) string {
	scope := sha256.Sum256(j.Encode([]any{path, step}))
	return fmt.Sprintf("orchestrator.%s.%x.json", run, scope)
}

func executionCheckpointPath(cwd, run, step, path string) string {
	return filepath.Join(cwd, ".work", checkpointName(run, step, path))
}

// Structured effects use the same string-map checkpoints as script helpers.
// A retained execution id distinguishes retrying a lost transition from starting
// a fresh host after an action's outcome became uncertain.
func executionCheckpoint(state, f *Object) (string, string, *Object, error) {
	scope := object(state.Get("scope"))
	step := executionStep(f)
	kind := text(step.Get("type"))
	if text(scope.Get("runId")) == "" || includes(kind, "loop", "orchestrator") {
		return "", "", nil, nil
	}
	if kind == "until" && truthy(object(step.Get("config")).Get("stopStepId")) {
		return "", "", nil, nil
	}
	path := executionCheckpointPath(text(scope.Get("cwd")), text(scope.Get("runId")), text(step.Get("id")), text(f.Get("path")))
	required := false
	if step.Get("resumePolicy") != "idempotent" {
		for _, id := range array(scope.Get("interrupted")) {
			required = required || id == executionKey(f)
		}
	}
	value, err := runStateRequest(j.New("op", "read", "path", path, "required", required))
	if err != nil {
		return "", "", nil, storageError("Playbook action checkpoint is unavailable: "+path, err)
	}
	iteration := 0
	if kind == "until" {
		iteration = int(number(f.Get("iteration")))
	}
	return path, fmt.Sprintf("call:%d", iteration), object(value), nil
}

func saveExecutionCheckpoint(path string, values *Object) error {
	raw, err := j.Marshal(values, true)
	if err == nil {
		_, err = runStateRequest(j.New("op", "write", "path", path, "text", string(raw)+"\n"))
	}
	if err != nil {
		return storageError("Playbook action checkpoint save is pending: "+path, err)
	}
	return nil
}

func beginExecutionCall(state, f *Object) (bool, error) {
	path, key, values, err := executionCheckpoint(state, f)
	if err != nil || path == "" {
		return false, err
	}
	if output, ok := values.Get(key).(string); ok {
		f.Set("returned", output)
		return true, nil
	}
	executionID := object(state.Get("scope")).Get("executionId")
	if pending := values.Get(key + ":run"); pending != nil && pending != executionID && executionStep(f).Get("resumePolicy") != "idempotent" {
		panic(&uncertainHelper{fmt.Sprintf(`Step "%s" has an uncertain result; it was not repeated. Inspect the retained run before resuming.`, text(executionStep(f).Get("id")))})
	}
	values.Set(key+":run", executionID)
	return false, saveExecutionCheckpoint(path, values)
}

func finishExecutionCall(state, f, input *Object) error {
	if input.Get("notDispatched") != true && (input.Get("stopped") == true || input.Get("cancelled") == true || input.Has("error")) {
		return nil // Preserve the intent; neither a timeout nor a lost reply confirms an outcome.
	}
	path, key, values, err := executionCheckpoint(state, f)
	if err != nil || path == "" {
		return err
	}
	if input.Get("notDispatched") != true {
		values.Set(key, input.Get("value"))
	}
	values.Del(key + ":run")
	return saveExecutionCheckpoint(path, values)
}
