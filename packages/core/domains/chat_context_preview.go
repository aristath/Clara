package domains

import (
	"context"
	"path/filepath"
	"time"

	chatcontext "github.com/aristath/go-chat-context"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Preview uses the same context and request projection as execution, without
// creating a live run or sending a completion request.
func (h *Handler) previewChatContext(ctx context.Context, user string, body *j.Object, lease string) (*j.Object, error) {
	c, err := h.prepareChatContext(ctx, user, body, lease)
	if err != nil {
		return nil, err
	}
	window := chatcontext.PlanningWindow(c.settings.Get("contextSize"), c.modelWindow)
	tools, err := c.exposure.definitions("visible")
	if err != nil {
		return nil, err
	}
	messages := newChatMessages(c)
	if err := messages.bound(chatcontext.ResultContextBudget(window)); err != nil {
		return nil, err
	}
	// Assembly already selected and recalled these sources. The preview only
	// projects that result, exactly as the sent-request inspection does.
	frame, err := chatcontext.NewSystemContextFrame(c.frame)
	if err != nil {
		return nil, err
	}
	references := make([]any, len(messages.current))
	for index, message := range messages.current {
		references[index] = messages.references[objectValue(message)]
	}
	selected, err := frame.ProjectCounted(messages.current, j.New("tools", tools, "recollections", c.assembled.Get("recollections"),
		"references", references, "stableRecollections", true, "historyTokenLimit", window*historyPercent(c.settings)/100, "tokenLimit", window-chatcontext.Margin(window)-chatcontext.Reserve(window, nil)), h.contextTokenCounter(ctx, j.New("settings", c.settings, "frame", c.frame)))
	if err != nil {
		return nil, err
	}
	wire := []any{}
	for at, value := range values(selected.Get("indices")) {
		index := int(contextNumber(value))
		patch := values(selected.Get("messages"))[at]
		if index < 0 {
			wire = append(wire, patch)
		} else {
			message := objectValue(messages.current[index])
			if patch != nil {
				message = message.Copy().Merge(objectValue(patch))
			}
			wire = append(wire, message)
		}
	}
	requestInput := j.New("contextAuthoritative", true, "model", c.settings.Get("defaultModel"), "messages", wire, "tools", tools, "contextWindow", window)
	if c.temperature != nil {
		requestInput.Set("temperature", c.temperature)
	}
	if c.route.Has("effectiveReasoningEffort") {
		requestInput.Set("reasoningEffort", c.route.Get("effectiveReasoningEffort"))
	}
	request, err := response.BuildModelRequest(requestInput, false, filepath.Join(h.root, "model-templates"))
	if err != nil {
		return nil, err
	}
	request = response.NormalizeRequest(request)
	snapshot := j.New("template", objectValue(c.frame.Get("template")).Get("source"), "memoryOmissions", selected.Get("memoryOmissions"),
		"source", "preview", "capturedAt", float64(time.Now().UnixMilli()), "request", request)
	if body.Get("countTokens") == true {
		snapshot.Set("tokenCount", countChatContext(ctx, c.settings, request, window))
	}
	return snapshot, nil
}

// An unavailable tokenizer must not hide the assembled context or be reported
// as an empty prompt. The router endpoint only pins already loaded instances.
func countChatContext(ctx context.Context, settings, request *j.Object, window float64) *j.Object {
	count := j.New("tokens", nil, "model", request.Get("model"), "contextWindow", window, "capturedAt", float64(time.Now().UnixMilli()))
	value, err := response.Metadata(ctx, "metadata-router-request", j.New(
		"client", response.ModelConnection(settings.Get("llmBaseUrl"), settings.Get("llmApiKey"), "normal"),
		"path", "/api/token-count", "body", request, "timeoutMs", 35000))
	if err != nil {
		count.Set("error", "Token counting is temporarily unavailable: "+err.Error())
		return count
	}
	reply := objectValue(value)
	result := objectValue(reply.Get("body"))
	if reply.Get("ok") != true {
		message := stringValue(result.Get("error"))
		if message == "" {
			message = "The model router could not count this context. Check its token-counting support and retry."
		}
		count.Set("error", message)
		return count
	}
	tokens := contextNumber(result.Get("tokens"))
	if !j.SafeInteger(j.Number(result.Get("tokens"))) || tokens < 0 {
		count.Set("error", "The model router did not return a token count")
		return count
	}
	count.Set("tokens", tokens)
	if model := stringValue(result.Get("model")); model != "" {
		count.Set("model", model)
	}
	if discovered := contextNumber(result.Get("contextWindow")); discovered > 0 && discovered < window {
		count.Set("contextWindow", discovered)
	}
	count.Set("capturedAt", float64(time.Now().UnixMilli()))
	return count
}
