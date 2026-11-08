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
	selected, err := frame.Project(messages.current, j.New("tools", tools, "recollections", c.assembled.Get("recollections"),
		"references", references, "tokenLimit", window-chatcontext.Margin(window)-chatcontext.Reserve(window, nil)))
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
	requestInput := j.New("model", c.settings.Get("defaultModel"), "messages", wire, "tools", tools, "contextWindow", window)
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
	return j.New("template", objectValue(c.frame.Get("template")).Get("source"), "memoryOmissions", selected.Get("memoryOmissions"),
		"source", "preview", "capturedAt", float64(time.Now().UnixMilli()), "request", response.NormalizeRequest(request)), nil
}
