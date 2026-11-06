package conversations

import (
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func mutationMessageResult(message, before, after *Object, changed bool) *Object {
	id := obj(after.Get("metadata")).Get("id")
	ids := []any{}
	if changed {
		ids = append(ids, id)
	}
	result := mutationResult(message, ids)
	if changed && message.Get("state") == "final" {
		result.Set("finalized", []any{id})
	}
	if changed && !j.DeepEqual(obj(before.Get("state")).Get("read"), obj(after.Get("state")).Get("read")) {
		result.Set("readUpdated", []any{id})
	}
	return result
}
func (a *autonomyRequest) mutationAppend(directory string, row, chat *Object) (any, error) {
	q := a.q
	content, request := queueContent(q.Get("content")), str(q.Get("requestId"))
	if request == "" {
		return nil, fmt.Errorf("Message request identity is required")
	}
	if existing := chatRunMessage(chat, request); existing != nil {
		if existing.Get("role") != q.Get("role") || string(Encode(queueContent(existing.Get("content")))) != string(Encode(content)) {
			return nil, fmt.Errorf("Request receipt was reused for different message content")
		}
		if err := a.stateConfirm(directory, row); err != nil {
			return nil, err
		}
		result := mutationMessageResult(existing, chat, chat, truth(q.Get("recovering")))
		if truth(q.Get("recovering")) && chatRunReadPending(chat, existing) {
			result.Set("readUpdated", []any{obj(chat.Get("metadata")).Get("id")})
		}
		return result, nil
	}
	if err := deletionAdmission(a.guard, directory, str(obj(chat.Get("metadata")).Get("id"))); err != nil {
		return nil, err
	}
	if mutationSourceChanged(q, row) {
		return nil, errConversationChanged
	}
	now := j.Number(q.Get("now"))
	if !followUpFinite(now) {
		return nil, fmt.Errorf("Invalid conversation time")
	}
	id, err := runStore(New("op", "next-id", "directory", directory))
	if err != nil {
		return nil, stateStorage(err)
	}
	state := q.Get("state")
	if state == nil {
		state = "final"
	}
	var finalized any
	if state == "final" {
		finalized = now
	}
	message := New("id", id, "session_id", obj(chat.Get("metadata")).Get("id"), "role", q.Get("role"), "content", content, "created_at", now, "state", state, "finalized_at", finalized, "request_id", request)
	chat.Set("messages", append(arr(chat.Get("messages")), message))
	metadata := obj(chat.Get("metadata"))
	metadata.Set("updated_at", now)
	if truth(q.Get("fallbackTitle")) && q.Get("role") == "user" && metadata.Get("name_source") == "pending" {
		metadata.Set("name", fallbackChatTitle(displayChatContent(content)))
		metadata.Set("name_source", "fallback")
	}
	if err := a.mutationSave(directory, row, chat); err != nil {
		return nil, err
	}
	saved, err := a.stateRead(directory, str(obj(chat.Get("metadata")).Get("id")))
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, stateStorage(fmt.Errorf("Published reply is unavailable; restore it before retrying"))
	}
	after := obj(saved.Get("chat"))
	return mutationMessageResult(messageByID(after, id), obj(row.Get("chat")), after, true), nil
}
