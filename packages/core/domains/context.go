package domains

import (
	"context"
	"fmt"
	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func contextNumber(value any) float64 {
	switch n := j.Number(value).(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case uint64:
		return float64(n)
	default:
		return 0
	}
}

func (h *Handler) contextCall(ctx context.Context, user string, input *j.Object) (reply *j.Object) {
	defer func() { reply.Set("definitionSources", wireObject(h.definitions.DefinitionSources())) }()
	if err := h.definitions.ObserveDefinitionSources(objectValue(input.Get("definitionSources"))); err != nil {
		return fileReply(nil, err)
	}
	var value any
	var err error
	switch input.Get("op") {
	case "sent-context":
		value, err = h.contextSnapshot(ctx, input)
	case "context-metadata":
		metadata, _ := j.Decode([]byte(stringValue(input.Get("meta"))))
		value = conversations.ContextMetadata(objectValue(metadata))
	case "assemble-chat":
		value, err = h.assembleChatContext(ctx, user, input)
	case "select-context":
		value, err = h.selectSystemContext(ctx, user, input)
	case "inner-observations":
		var messages, refs []any
		messages, refs, err = h.contextInnerObservations(input)
		value = j.New("messages", messages, "references", refs)
	case "message-project":
		value, err = h.projectContextMessage(ctx, user, input)
	case "message-text":
		message := objectValue(input.Get("message"))
		placeholder := ""
		for _, part := range values(message.Get("content")) {
			if objectValue(part).Get("type") == "image_url" {
				var template *chatcontext.ContextTemplate
				template, err = chatcontext.LoadContextTemplate(h.root, h.appRoot, "chat")
				if err == nil {
					placeholder = chatcontext.FormatContext(template.Formats(), "FORMAT_IMAGE_PLACEHOLDER", nil)
				}
				break
			}
		}
		value = chatcontext.MessageText(message, placeholder)
	case "system-context":
		value, err = h.systemContext(ctx, user, input)
	case "working-memory":
		value, err = h.contextWorkingMemory(user, input)
	case "events-context":
		var text string
		text, err = h.contextEvents(ctx, input)
		if text != "" {
			value = text
		}
	case "songya-recall":
		value, err = songyaRecall(ctx, user, objectValue(input.Get("settings")), values(input.Get("messages")))
	default:
		err = fmt.Errorf("Unknown context operation %s", stringValue(input.Get("op")))
	}
	if err != nil {
		reply := mediaReply(nil, err)
		if reply.Get("code") == "UNSUPPORTED_IMAGE_FORMAT" {
			reply.Set("status", 415)
		}
		return reply
	}
	return fileReply(value, nil)
}

// Word boundaries run in the existing host owner, where the deployed ICU is
// installed. No second store or container-side ICU substitute is opened.
func contextWordCounts(input *j.Object) *j.Object {
	counts := []any{}
	for _, segments := range values(input.Get("segments")) {
		count, err := chatcontext.CompactWordCount(values(segments))
		if err != nil {
			return j.New("error", err.Error())
		}
		counts = append(counts, float64(count))
	}
	return j.New("result", counts)
}
