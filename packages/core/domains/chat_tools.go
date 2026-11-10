package domains

import (
	"errors"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Calls are executed in model order. Full outputs go to the canonical transcript;
// the model receives the existing bounded projection and retrieval identity.
func (e *chatExposure) executeCalls(run *j.Object, calls []any, requestIndex any, workspace string, recovery []any, budget float64, continuation *j.Object, parts func([]any) (bool, error), activity func(string, *j.Object) error) ([]any, error) {
	messages, media, imageObservations := []any{}, []any{}, []any{}
	for _, value := range calls {
		call := objectValue(value)
		function := objectValue(call.Get("function"))
		name, raw := stringValue(function.Get("name")), "{}"
		if function.Has("arguments") {
			raw = stringValue(function.Get("arguments"))
		}
		if _, err := parts([]any{j.New("type", "tool_call", "id", call.Get("id"), "name", name, "args", raw)}); err != nil {
			return nil, err
		}
		expanded := j.New()
		started := j.New("requestIndex", requestIndex, "toolCallId", call.Get("id"), "name", name, "rawArguments", raw)
		discovery := j.New("name", name)
		var output any
		parsed, callErr := j.Decode([]byte(raw))
		if callErr == nil {
			if objectValue(parsed) == nil {
				callErr = errors.New("Tool arguments must be a JSON object")
			} else {
				reply := e.h.privateDomainCall(e.ctx, j.New("domain", "paths", "op", "expandToolArguments", "tool", name, "user", e.user, "value", parsed, "context", j.New("workspace", workspace)))
				if reply.Has("error") {
					callErr = errors.New(stringValue(reply.Get("error")))
				} else {
					expanded = objectValue(reply.Get("result"))
				}
			}
		}
		started.Set("arguments", expanded)
		startedEmitted := callErr == nil
		if startedEmitted {
			if err := activity("tool.call.started", started); err != nil {
				return nil, err
			}
			if group, ok := expanded.Get("group").(string); ok {
				discovery.Set("group", group)
			}
			if name == "tools_list" {
				if err := activity("capability.discovery.started", discovery); err != nil {
					return nil, err
				}
			}
			owner := j.New("runId", run.Get("id"), "workspace", workspace, "continuation", continuation)
			if truthy(run.Get("sessionId")) {
				owner.Set("sessionId", run.Get("sessionId"))
			}
			if contextNumber(run.Get("assistantMessageId")) > 0 {
				owner.Set("messageId", run.Get("assistantMessageId"))
			}
			output, callErr = e.dispatch(name, expanded, stringValue(call.Get("id")), owner, recovery, budget)
		}
		text, textErr := e.h.toolResultText(output)
		if callErr == nil {
			callErr = textErr
		}
		attachments := []any{}
		observations := []any{}
		result := objectValue(output)
		if callErr != nil {
			text = "Error: " + callErr.Error()
			if !startedEmitted {
				if err := activity("tool.call.started", started.Copy().Merge(j.New("error", callErr.Error()))); err != nil {
					return nil, err
				}
			}
		} else if result != nil {
			observations = values(result.Get("observations"))
			if result.Get("ok") != true {
				text = "Error: " + text
			}
			projected := e.h.foregroundToolAttachments(e.ctx, e.user, values(result.Get("attachments")))
			attachments = values(projected.Get("parts"))
			text += stringValue(projected.Get("notice"))
		}
		archive := text
		materialize := j.New("toolCallId", call.Get("id"), "result", text, "maxContextBytes", budget)
		for _, pair := range [][2]string{{"sessionId", "sessionId"}, {"assistantMessageId", "messageId"}} {
			if truthy(run.Get(pair[0])) {
				materialize.Set(pair[1], run.Get(pair[0]))
			}
		}
		for _, key := range []string{"resultId", "resultUpdatedAt"} {
			if result.Has(key) {
				materialize.Set(key, result.Get(key))
			}
		}
		saved, err := e.toolResults("materialize-context", j.New("input", materialize))
		if err != nil {
			text = chatcontext.BoundedResult(text, result.Get("resultId"), budget)
		} else {
			text = stringValue(objectValue(saved).Get("contextResult"))
		}
		finished := j.New("requestIndex", requestIndex, "toolCallId", call.Get("id"), "name", name, "result", text)
		part := j.New("type", "tool_result", "id", call.Get("id"), "name", name, "result", archive)
		if strings.HasPrefix(archive, "Error: ") {
			finished.Set("error", strings.TrimPrefix(archive, "Error: "))
			part.Set("isError", true)
			discovery.Set("error", strings.TrimPrefix(archive, "Error: "))
		}
		if err := activity("tool.call.finished", finished); err != nil {
			return nil, err
		}
		if name == "tools_list" {
			if err := activity("capability.discovery.finished", discovery); err != nil {
				return nil, err
			}
		}
		published, err := parts(append([]any{part}, attachments...))
		if err != nil {
			return nil, err
		}
		if published {
			owner := j.New("runId", run.Get("id"), "sessionId", run.Get("sessionId"), "messageId", run.Get("assistantMessageId"), "workspace", workspace)
			if err := e.acknowledge(name, stringValue(call.Get("id")), owner); err != nil {
				return nil, err
			}
		}
		messages = append(messages, j.New("role", "tool", "tool_call_id", call.Get("id"), "content", text))
		if callErr == nil && result.Get("ok") == true {
			imageObservations = append(imageObservations, observations...)
		}
		for _, value := range attachments {
			if kind := objectValue(value).Get("type"); kind == "image" || kind == "video" {
				media = append(media, value)
			}
		}
	}
	if len(media) > 0 {
		projection, err := e.h.projectContextMessage(e.ctx, e.user, j.New("toolMedia", true, "parts", media))
		if err != nil {
			return nil, err
		}
		messages = append(messages, values(projection.Get("messages"))...)
	}
	return append(messages, imageObservations...), nil
}
