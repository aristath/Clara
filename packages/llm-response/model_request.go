package response

import (
	"errors"

	chatcontext "github.com/aristath/go-chat-context"
)

func contextValue(op string, args ...any) (any, error) {
	reply := chatcontext.Run(New("op", op, "args", args))
	if reply.Has("error") {
		return nil, errors.New(text(reply.Get("error")))
	}
	return reply.Get("result"), nil
}

// BuildModelRequest is shared by the model invocation and context preview.
// Capacity policy remains with the existing context package.
func BuildModelRequest(input *Object, tool bool, templates string) (*Object, error) {
	params := New("model", input.Get("model"), "messages", input.Get("messages"), "parallel_tool_calls", false, "stream", true)
	if len(arr(input.Get("tools"))) > 0 {
		params.Set("tools", input.Get("tools"))
	}
	if input.Has("temperature") {
		params.Set("temperature", input.Get("temperature"))
	}
	effort := input.Get("reasoningEffort")
	if !tool && effort == "off" {
		params.Set("chat_template_kwargs", New("enable_thinking", false))
	} else if truth(effort) {
		params.Set("reasoning_effort", effort)
	}
	budgetOp := "output-limit"
	budgetArgs := []any{input.Get("maxTokens")}
	if tool {
		budgetOp, budgetArgs = "reserve", []any{input.Get("contextWindow"), input.Get("maxTokens")}
	} else {
		params.Set("stream_options", New("include_usage", true))
		if truth(input.Get("newThought")) {
			params.Set("continue_final_message", false)
			params.Set("add_generation_prompt", true)
			params.Set("chat_template_kwargs", New("enable_thinking", true, "preserve_thinking", true))
		}
	}
	reserved, err := contextValue(budgetOp, budgetArgs...)
	if err != nil {
		return nil, err
	}
	params.Set("max_tokens", reserved)
	// Tool requests apply templates at the HTTP boundary, as they always have.
	if truth(input.Get("contextAuthoritative")) {
		kwargs := obj(params.Get("chat_template_kwargs")).Copy()
		kwargs.Set("clara_context_authoritative", true)
		params.Set("chat_template_kwargs", kwargs)
	}

	if tool {
		return params, nil
	}
	return WithTemplates(params, templates)
}

// CompletionRequest translates the shared one-shot inputs into provider parameters.
func CompletionRequest(input *Object) *Object {
	params := New("model", input.Get("model"), "stream", false, "messages", input.Get("messages"))
	if input.Has("temperature") {
		params.Set("temperature", input.Get("temperature"))
	}
	if input.Has("maxTokens") {
		params.Set("max_tokens", input.Get("maxTokens"))
	}
	if input.Has("thinking") {
		params.Set("chat_template_kwargs", New("enable_thinking", input.Get("thinking")))
	}
	if effort := input.Get("reasoningEffort"); effort == "off" {
		params.Set("chat_template_kwargs", New("enable_thinking", false))
	} else if truth(effort) {
		params.Set("reasoning_effort", effort)
	}
	return params
}

func IsolatedRequest(input *Object) (*Object, error) {
	params := CompletionRequest(input)
	budget, err := contextValue("output-limit", input.Get("maxTokens"))
	if err != nil {
		return nil, err
	}
	return params.Merge(New("max_tokens", budget)), nil
}

func SubconsciousRequest(input *Object) *Object {
	model := input.Get("model")
	if model == nil {
		model = "subconcious"
	}
	messages := []any{}
	if input.Has("system_prompt") {
		messages = append(messages, New("role", "system", "content", input.Get("system_prompt")))
	}
	messages = append(messages, New("role", "user", "content", input.Get("prompt")))
	params := New("model", model, "messages", messages, "stream", false)
	for _, field := range []string{"max_tokens", "temperature"} {
		if input.Has(field) {
			params.Set(field, input.Get(field))
		}
	}
	if input.Has("thinking") {
		params.Set("chat_template_kwargs", New("enable_thinking", input.Get("thinking")))
	}
	return params
}
