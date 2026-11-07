package domains

import (
	"context"
	"fmt"
	"strings"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// M4 retains the physical model exchange; Go prepares and presents the actual
// callback using the selected runtime, rather than admitting a default worker.
func (h *Handler) beginPlaybookAgent(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "playbook-agent-prepare")
	hold := func(failure *j.Object) *j.Object {
		return h.retainToolReply(ctx, q, failure.Copy().Merge(j.New("next", q, "delay", 250, "retryable", true)))
	}
	args := objectValue(q.Get("args"))
	prompt, err := h.toolString(args, "prompt", true)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	id, err := h.toolString(args, "agent", false)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	system, err := h.toolString(args, "system_prompt", false)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	effort, err := h.toolString(args, "reasoning_effort", false)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	runtime := objectValue(objectValue(q.Get("context")).Get("agentRuntime"))
	if id == "magi" {
		options := j.New("agent", "magi")
		if effort == "" {
			effort = stringValue(runtime.Get("reasoningEffort"))
		}
		if effort != "" {
			options.Set("reasoningEffort", effort)
		}
		q.Set("playbookAgentMagi", true)
		q.Set("effect", j.New("kind", "agent", "prompt", prompt, "options", options))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	effect := j.New("kind", "playbook-agent", "prompt", prompt, "context", q.Get("context"), "scope", q.Get("permissionScope"))
	if args.Get("system_prompt") != nil {
		effect.Set("systemPrompt", system)
	}
	if id != "" {
		found := h.privateDomainCall(ctx, j.New("domain", "instructions", "op", "resolve-agent", "id", id, "skills", false, "user", objectValue(q.Get("toolInvocation")).Get("user")))
		if found.Get("error") != nil {
			if found.Get("retryable") == true || found.Get("errno") != nil {
				return hold(found)
			}
			return h.retainToolReply(ctx, q, found)
		}
		agent := objectValue(found.Get("result"))
		if agent == nil {
			text, err := h.llmString("tool_errors.agent.not_found", map[string]any{"agent": id})
			if err != nil {
				return hold(fileReply(nil, err))
			}
			return h.retainToolReply(ctx, q, fileReply(nil, fmt.Errorf("%s", text)))
		}
		effect.Set("systemPrompt", agent.Get("systemPrompt"))
		if agent.Get("temperature") != nil {
			effect.Set("temperature", agent.Get("temperature"))
		}
	}
	if effort == "" {
		if runtime.Has("reasoningEffort") {
			effect.Set("reasoningEffort", runtime.Get("reasoningEffort"))
		}
	} else {
		reasoning := response.ModelReasoning(j.New("settings", runtime.Get("reasoningSettings"), "selectedEffort", effort))
		if reasoning.Has("effort") {
			effect.Set("reasoningEffort", reasoning.Get("effort"))
		}
	}
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) finishPlaybookAgent(ctx context.Context, q *j.Object) *j.Object {
	raw := q.Get("providerResult")
	if q.Get("playbookAgentMagi") == true {
		return h.retainToolReply(ctx, q, j.New("result", raw))
	}
	result := objectValue(raw)
	text := stringValue(result.Get("result"))
	seen := values(result.Get("toolsSeen"))
	if len(seen) > 0 {
		unique := []string{}
		known := map[string]bool{}
		for _, tool := range seen {
			name := stringValue(tool)
			if !known[name] {
				unique = append(unique, name)
				known[name] = true
			}
		}
		var err error
		text, err = h.llmString("tool_results.subagent.summary", map[string]any{"count": len(seen), "tools": strings.Join(unique, ", "), "result": text})
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err).Merge(j.New("next", q, "delay", 250, "retryable", true)))
		}
	}
	return h.retainToolReply(ctx, q, j.New("result", text))
}
