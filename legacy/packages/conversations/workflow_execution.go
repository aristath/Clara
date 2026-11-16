package conversations

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strconv"
)

func ExecutionResources(policy *Object, user string) []any {
	resource := str(policy.Get("resource"))
	if resource == "" {
		return []any{}
	}
	switch resource {
	case "gpu":
		return []any{"host:gpu-b60"}
	case "asr":
		return []any{"host:asr-files"}
	case "browser":
		return []any{"host:firefox"}
	case "sentinel", "wallet":
		return []any{"server:" + resource}
	}
	return []any{user + ":" + resource}
}
func workflowSplit(value any) *Object {
	if value == nil {
		workflowFail("Cannot destructure property '_execution' of 'input' as it is null.")
	}
	input := obj(value)
	args := New()
	if input != nil {
		args = input.Copy()
	} else if values, ok := value.([]any); ok {
		for index, item := range values {
			args.Set(strconv.Itoa(index), item)
		}
	} else if text, ok := value.(string); ok {
		for index, unit := range j.CodeUnits(text) {
			args.Set(strconv.Itoa(index), j.FromUnits([]uint16{unit}))
		}
	}
	args.Del("_execution")
	if !input.Has("_execution") {
		return New("args", args, "options", New())
	}
	options := obj(input.Get("_execution"))
	if options == nil {
		workflowFail("_execution must be an object")
	}
	if options.Has("mode") {
		workflowFail("Execution modes were removed; tool calls wait for their result")
	}
	for _, key := range options.Keys() {
		if key != "depends_on" {
			workflowFail("Unknown _execution option")
		}
	}
	if options.Has("depends_on") {
		ids, ok := options.Get("depends_on").([]any)
		if !ok || len(ids) > 100 {
			workflowFail("_execution.depends_on must be an array of job IDs")
		}
		for _, id := range ids {
			if !isString(id) || str(id) == "" {
				workflowFail("_execution.depends_on must be an array of job IDs")
			}
		}
	}
	return New("args", args, "options", options)
}
