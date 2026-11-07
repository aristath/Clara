package domains

import (
	"context"
	"fmt"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Model policy stays native; the existing execution host retains the physical
// completion so replacing Core cannot repeat an accepted model request.
func (h *Handler) beginIsolatedTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "isolated-prepare")
	hold := func(failure *j.Object) *j.Object {
		return h.retainToolReply(ctx, q, failure.Copy().Merge(j.New("next", q, "delay", 250)))
	}
	args := objectValue(q.Get("args"))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	prompt, err := h.toolString(args, "prompt", true)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	id, err := h.toolString(args, "agent", false)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	var agent *j.Object
	if id != "" {
		found := h.privateDomainCall(ctx, j.New("domain", "instructions", "op", "resolve-agent", "id", id, "skills", false, "user", user))
		if found.Get("error") != nil {
			if found.Get("retryable") == true || found.Get("errno") != nil {
				return hold(found)
			}
			return h.retainToolReply(ctx, q, found)
		}
		agent = objectValue(found.Get("result"))
		if agent == nil {
			return h.retainToolReply(ctx, q, j.New("error", fmt.Sprintf("Agent '%s' not found", id)))
		}
	}
	loaded := h.setting(user, "load", nil)
	q.Set("observation", h.settings.Checkpoint())
	if loaded.Get("error") != nil {
		return hold(loaded.Copy().Merge(j.New("storage", true, "retryable", true)))
	}
	settings := objectValue(loaded.Get("result"))
	window, err := response.Metadata(ctx, "metadata-context", j.New("client", response.ModelConnection(settings.Get("llmBaseUrl"), settings.Get("llmApiKey"), "normal"), "model", settings.Get("defaultModel")))
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	if err := ctx.Err(); err != nil {
		return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR"))
	}
	effort, err := h.toolString(args, "reasoning_effort", false)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	route, err := response.ModelRoute(j.New("settings", settings, "kind", "isolated", "selectedEffort", effort, "agentTemperature", agent.Get("temperature")))
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	messages := []any{}
	if agent != nil {
		messages = append(messages, j.New("role", "system", "content", agent.Get("systemPrompt")))
	}
	messages = append(messages, j.New("role", "user", "content", prompt))
	input := j.New("model", route.Get("model"), "contextWindow", window, "messages", messages)
	if route.Has("effectiveReasoningEffort") {
		input.Set("reasoningEffort", route.Get("effectiveReasoningEffort"))
	}
	if route.Has("effectiveTemperature") {
		input.Set("temperature", route.Get("effectiveTemperature"))
	}
	params, err := response.RunContext(ctx, j.New("op", "isolated-request", "args", []any{input}))
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	q.Set("isolatedRequest", j.New("kind", "model-completion", "client", route.Get("client"), "params", params, "options", j.New("maxRetries", 0)))
	q.Set("stage", "isolated-ready")
	return h.readyIsolatedTool(ctx, q)
}

func (h *Handler) readyIsolatedTool(ctx context.Context, q *j.Object) *j.Object {
	if err := ctx.Err(); err != nil {
		return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR"))
	}
	if failure := h.reauthorizeToolInvocation(q); failure != nil {
		if failure.Get("retryable") == true {
			return h.retainToolReply(ctx, q, failure.Copy().Merge(j.New("next", q, "delay", 250)))
		}
		return h.retainToolReply(ctx, q, failure)
	}
	q.Set("effect", q.Get("isolatedRequest"))
	q.Del("isolatedRequest")
	q.Del("stage")
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func isolatedToolResult(outcome *j.Object) *j.Object {
	choices := values(objectValue(outcome.Get("result")).Get("choices"))
	var choice *j.Object
	if len(choices) > 0 {
		choice = objectValue(choices[0])
	}
	content, ok := objectValue(choice.Get("message")).Get("content").(string)
	if choice.Get("finish_reason") != "stop" || !ok || j.Trim(content) == "" {
		return j.New("error", "Agent did not return a complete response; its input remains stored in the job")
	}
	return j.New("result", content)
}
