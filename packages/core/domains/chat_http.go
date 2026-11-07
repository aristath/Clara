package domains

import (
	"math"
	"path/filepath"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Public requests carry user input, never the follow-up dispatcher's provenance.
// The execution owner's atomic admission remains the final authority after these
// HTTP checks, including when history changes while a request is being prepared.
func (h *Handler) prepareChatRequest(user string, input *j.Object) (*j.Object, error) {
	input = input.Copy().Without("followUp")
	if _, ok := input.Get("messages").([]any); !ok {
		return nil, failure{400, "messages must be an array"}
	}
	session := stringValue(input.Get("sessionId"))
	if input.Has("newThoughtMessageId") {
		number, ok := input.Get("newThoughtMessageId").(float64)
		if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number < 1 || number > 9007199254740991 || math.Trunc(number) != number || session == "" {
			return nil, failure{400, "A new thought requires a session and a positive message ID"}
		}
	}
	if !truthy(input.Get("sessionId")) {
		return input, nil
	}
	fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", session)
	value, err := h.conversationRead(fields, "session")
	if err != nil {
		return nil, err
	}
	if value == nil {
		return nil, failure{404, "Session not found"}
	}
	row := objectValue(value)
	if err := h.conversationUnlocked(fields, row); err != nil {
		return nil, err
	}
	run, err := h.liveRuns.Lookup(user, session, "")
	if err != nil {
		return nil, err
	}
	if run != nil {
		return nil, failure{409, "Chat run already in progress"}
	}
	if input.Has("newThoughtMessageId") {
		reply := h.conversations.Call(j.New("op", "read", "directory", fields.Get("directory"), "id", session), nil)
		if reply.Has("error") {
			return nil, conversationFailure(reply)
		}
		if denied := conversations.CheckNewThought(objectValue(objectValue(reply.Get("value")).Get("chat")), input.Get("newThoughtMessageId")); denied != nil {
			return nil, failure{denied.Status, denied.Message}
		}
	}
	return input, nil
}
