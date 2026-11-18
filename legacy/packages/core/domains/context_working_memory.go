package domains

import (
	"log"
	"slices"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Loader state is an opaque data snapshot carried by the existing run. It
// survives a replaceable Core owner without a registry or persistent sidecar.
func (h *Handler) contextWorkingMemory(user string, input *j.Object) (any, error) {
	state := objectValue(input.Get("state"))
	content := stringValue(state.Get("content"))
	result := func(value string) *j.Object { return j.New("value", value, "state", j.New("content", content)) }
	permitted, err := h.conversationState("tool-policy", j.New("command", "permitted", "scope", input.Get("scope"), "names", []any{"conversation_memory_read"}, "userId", user))
	if err != nil {
		return nil, err
	}
	if !truthy(input.Get("sessionId")) || !slices.Contains(values(permitted), any("conversation_memory_read")) {
		return result(""), nil
	}
	note, err := h.conversationState("working-memory", j.New("directory", input.Get("directory"), "sessionId", input.Get("sessionId"), "command", "read"))
	if err != nil {
		log.Printf("Conversation memory reload skipped; continuing with the last readable note: %v", err)
	} else {
		content = stringValue(note)
	}
	budget := float64(12000)
	if input.Get("maxBytes") != nil {
		budget = contextNumber(input.Get("maxBytes"))
	}
	preview := conversations.PreviewText(content, budget)
	projection := j.New("content", preview)
	if reader, err := h.contextReader(user, input); err == nil && reader != nil {
		projection.Set("reader", reader)
	}
	if preview != content {
		projection.Set("truncated", true)
		// JS spread counts code points, including each unpaired UTF16 unit.
		count := 0
		for index := 0; index < len(preview); {
			_, size := j.Rune(preview[index:])
			index += size
			count++
		}
		projection.Set("continuation_offset", float64(count))
	}
	return result(string(j.Encode(projection))), nil
}

func (h *Handler) contextReader(user string, input *j.Object) (*j.Object, error) {
	chat, err := h.contextDocument(input)
	if err != nil {
		return nil, err
	}
	reader := objectValue(objectValue(chat.Get("state")).Get("reader"))
	if !conversations.ValidReader(reader) || truthy(reader.Get("finished")) {
		return nil, nil
	}
	requestID := float64(0)
	for _, entry := range values(chat.Get("messages")) {
		message := objectValue(entry)
		if message.Get("state") == "final" && message.Get("role") == "user" && !chatcontext.IsContinuation(conversations.SearchableText(objectValue(message.Get("content")), false, "user")) {
			requestID = contextNumber(message.Get("id"))
		}
	}
	if reader.Get("requestId") != requestID {
		return nil, nil
	}
	target := input.Copy().Merge(j.New("sessionId", reader.Get("sessionId")))
	other, err := h.contextDocument(target)
	if err != nil || other == nil {
		return nil, err
	}
	metadata := objectValue(other.Get("metadata"))
	locked, err := h.conversationState("privacy", j.New("command", "locked", "row", metadata, "directory", input.Get("directory"), "userId", user))
	if err != nil || locked == true {
		return nil, err
	}
	value := j.New("session_id", reader.Get("sessionId"), "last_read_message", reader.Get("lastRead"), "remaining_messages", float64(len(values(reader.Get("messages"))))-contextNumber(reader.Get("index")), "note", "This is your reading position, not proof that a memory was checked or saved.")
	if truthy(reader.Get("offset")) {
		value.Set("more_of_this_message", true)
	}
	return value, nil
}
