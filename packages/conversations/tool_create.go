package conversations

import "errors"

// Assistant-first chats use the existing allocator, canonical writer and
// deletion guards. The live caller retains this plan before publication.
func (a *autonomyRequest) createChatTool() (any, error) {
	directory := str(a.q.Get("directory"))
	plan := obj(a.q.Get("plan"))
	id := str(a.q.Get("sessionId"))
	if plan != nil {
		id = str(plan.Get("sessionId"))
	}
	if id == "" {
		var err error
		id, err = jobUUID()
		if err != nil {
			return nil, err
		}
	}
	if err := deletionAdmission(a.guard, directory, id); err != nil {
		return nil, err
	}
	if a.deletedConversation(directory, id) != "" {
		return nil, errors.New("Conversation was deleted")
	}
	row, err := a.stateRead(directory, id)
	if err != nil {
		return nil, err
	}
	if row != nil {
		if obj(obj(obj(row.Get("chat")).Get("metadata")).Get("meta")).Get("initiated_by_clara") != true {
			return nil, errors.New("Conversation ID is already in use")
		}
		if err := a.stateConfirm(directory, row); err != nil {
			return nil, err
		}
	} else if plan != nil {
		if obj(plan.Get("chat")) == nil {
			return nil, errors.New("Conversation was deleted")
		}
		if err := a.mutationSave(directory, nil, obj(plan.Get("chat"))); err != nil {
			return nil, err
		}
	}
	if plan != nil {
		return plan.Get("saved"), nil
	}
	result := New("ok", true, "text", "Chat saved with your opening message and available in the web UI.", "data", New("user_id", a.q.Get("userId"), "session_id", id))
	changes := mutationResult(true, []any{})
	saved := New("result", result, "fields", New("directory", directory, "sessionId", id, "updateReadState", a.q.Get("updateReadState") != false), "changes", changes)
	plan = New("sessionId", id, "saved", saved)
	if row == nil {
		mid, err := runStore(New("op", "next-id", "directory", directory))
		if err != nil {
			return nil, stateStorage(err)
		}
		if err := a.directory(directory); err != nil {
			return nil, stateStorage(err)
		}
		now := a.q.Get("now")
		plan.Set("chat", New("metadata", New("format", 2, "id", id, "name", a.q.Get("title"), "name_source", "manual", "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", New("initiated_by_clara", true)), "messages", []any{New("id", mid, "session_id", id, "role", "assistant", "content", New("version", 1, "parts", []any{New("type", "text", "text", a.q.Get("message"))}), "created_at", now, "state", "final", "finalized_at", now)}))
		chat := obj(plan.Get("chat"))
		prepared, err := prepareDocumentWrite(chat, nil, a.q.Get("updateReadState") != false, true)
		if err != nil {
			return nil, err
		}
		saved.Set("changes", mutationHistoryResult(nil, chat, prepared.persisted))
	}
	return plan, nil
}
