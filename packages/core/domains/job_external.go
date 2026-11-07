package domains

import (
	"context"
	"fmt"
	"slices"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func externalToolJob(job, external *j.Object, operation string) *j.Object {
	name := "mcp__sentinel__task_run_get"
	if operation == "cancel" {
		name = "mcp__sentinel__task_run_stop"
	}
	return job.Copy().Merge(j.New("name", name, "args", j.New("run_id", external.Get("id")),
		"callId", fmt.Sprintf("%s:%s:%s", stringValue(job.Get("callId")), operation, stringValue(external.Get("id")))))
}

// An explicit rejection can recover on a later stop attempt. Retire only that
// failed observation, preserving confirmed stops for other items in the batch.
func (x *executionRuntime) retireRejectedStop(ctx context.Context, job, next *j.Object) error {
	ack := x.handler.InvokeTool(ctx, jobUser(job), stringValue(job.Get("name")), nil,
		j.New("callId", jobInvocation(job), "next", next, "acknowledged", true))
	if ack.Get("acknowledged") != true {
		return fmt.Errorf("Rejected stop acknowledgement needs recovery: %s", stringValue(ack.Get("error")))
	}
	retained, err := x.providerRequest(ctx, jobUser(job), j.New("command", "list"))
	if err != nil {
		return err
	}
	for _, value := range values(retained.Get("calls")) {
		call := objectValue(value)
		input := objectValue(objectValue(call.Get("input")).Get("job"))
		if !strings.HasPrefix(stringValue(call.Get("id")), x.providerID(job, "")) || call.Get("status") != "done" || input.Get("callId") != job.Get("callId") {
			continue
		}
		if _, err := x.providerRequest(ctx, jobUser(job), j.New("command", "ack", "id", call.Get("id"), "receipt", call.Get("receipt"))); err != nil {
			return err
		}
	}
	return nil
}

func (x *executionRuntime) pollExternal(ctx context.Context, job *j.Object) (*j.Object, error) {
	outcomes := []any{}
	pending, unknown := false, false
	for _, value := range values(job.Get("external")) {
		if err := ctx.Err(); err != nil {
			return nil, context.Cause(ctx)
		}
		external := objectValue(value)
		if external.Get("kind") != "sentinel_run" && external.Get("kind") != "sentinel_research" {
			unknown = true
			outcomes = append(outcomes, j.New("id", external.Get("id"), "status", "unknown", "error", "External job provider is unavailable."))
			continue
		}
		result, err := x.invokePreparedTool(ctx, externalToolJob(job, external, "poll"), true)
		var status *j.Object
		if err == nil {
			var text string
			text, err = x.handler.toolResultText(result)
			if err == nil {
				var value any
				value, err = j.Decode([]byte(text))
				status = objectValue(value)
			}
		}
		if err != nil {
			message := strings.ToLower(err.Error())
			if strings.Contains(message, "not found") || strings.Contains(message, "unknown process") || strings.Contains(message, "does not exist") {
				unknown = true
				outcomes = append(outcomes, j.New("id", external.Get("id"), "status", "unknown", "error", err.Error()))
			} else {
				// A failed observation does not prove that the accepted action failed.
				pending = true
			}
			continue
		}
		if status == nil {
			unknown = true
			outcomes = append(outcomes, j.New("id", external.Get("id"), "status", "unknown"))
			continue
		}
		if slices.Contains([]string{"queued", "pending", "pending_confirmation", "pending_execution", "running", "acknowledged", "offered"}, stringValue(status.Get("status"))) {
			pending = true
		}
		outcomes = append(outcomes, status)
	}
	if pending {
		return nil, nil
	}
	failures := []any{}
	for _, value := range outcomes {
		if !slices.Contains([]string{"executed", "done", "completed", "succeeded"}, stringValue(objectValue(value).Get("status"))) {
			failures = append(failures, value)
		}
	}
	text := "External tool execution completed."
	if len(failures) > 0 {
		text = "External tool execution did not fully succeed: " + string(j.Encode(failures))
	}
	data := objectValue(objectValue(job.Get("result")).Get("data")).Copy().Merge(j.New("outcomes", outcomes, "external", job.Get("external")))
	if unknown {
		data.Set("outcomeUnknown", true)
	}
	if len(failures) > 0 {
		data.Set("partialOutcome", true)
	}
	if len(outcomes) == 1 {
		data.Set("command", outcomes[0])
	}
	return j.New("ok", len(failures) == 0, "text", text, "data", data), nil
}
