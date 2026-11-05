package playbooks

import (
	"fmt"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

type uncertainHelper struct{ message string }

func (e *uncertainHelper) Error() string { return e.message }

// Durable jobs and nested runs reconcile through their existing receipts. Calls
// without such an owner retain an intent rather than guessing after a crash.
func helperCheckpoint(kind, key string, cached, pending any, recoverable bool) (any, error) {
	if output, ok := cached.(string); ok {
		return j.New("cached", output), nil
	}
	intent := !recoverable && includes(kind, "run", "prompt", "magi", "tool", "tool-result")
	if intent && truthy(pending) {
		label := strings.ToUpper(kind[:1]) + kind[1:]
		if kind == "run" {
			label = "Shell"
		}
		return nil, &uncertainHelper{fmt.Sprintf("%s call %s has an uncertain result; it was not repeated. Inspect the retained run before resuming.", label, key)}
	}
	return j.New("intent", intent), nil
}
