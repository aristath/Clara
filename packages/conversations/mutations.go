package conversations

import (
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func firstUserMessage(chat *Object) *Object {
	for _, value := range arr(chat.Get("messages")) {
		if message := obj(value); message.Get("role") == "user" {
			return message
		}
	}
	return nil
}
func (a *autonomyRequest) mutationSave(directory string, row, chat *Object) error {
	if err := a.directory(directory); err != nil {
		return stateStorage(err)
	}
	a.changed, a.retry = true, true
	updateReadState := !a.q.Has("updateReadState") || truth(a.q.Get("updateReadState"))
	_, err := Write(directory, chat, row == nil, "", str(row.Get("fingerprint")), updateReadState, true)
	if err == nil {
		err = a.directory(directory)
	}
	return stateStorage(err)
}
func mutationResult(value any, changed []any) *Object {
	return New("value", value, "changed", changed)
}
func (a *autonomyRequest) mutation() (any, error) {
	q := a.q
	directory, id, command := str(q.Get("directory")), str(q.Get("sessionId")), str(q.Get("command"))
	if command == "reaction-review" {
		return a.reactionReview()
	}
	if command == "title-repairs" || command == "repair-titles" {
		return a.mutationTitleRepairs(directory)
	}

	if command == "reaction" || command == "reaction-read" || command == "reaction-target" {
		return a.mutationReaction(directory)
	}
	row, err := a.stateRead(directory, id)
	if err != nil {
		return nil, err
	}
	if command == "delete-begin" {
		if row == nil {
			return mutationResult(nil, []any{}), nil
		}
		key := deletionKey(directory, id)
		deleting := a.guard.Ensure("deleting")
		reservation := str(deleting.Get(key))
		if reservation == "" {
			reservation = str(q.Get("reservation"))
			if reservation == "" {
				return nil, fmt.Errorf("Deletion identity is required")
			}
			deleting.Set(key, reservation)
		}
		return mutationResult(reservation, []any{}), nil
	}
	if command == "session-update" || command == "replace" || command == "clear" || command == "privacy" || command == "title-generated" {
		if err := deletionAdmission(a.guard, directory, id); err != nil {
			return nil, err
		}
	}
	if command == "create" {
		if a.deletedConversation(directory, id) != "" {
			return nil, fmt.Errorf("Conversation was deleted")
		}
		name := j.Trim(str(q.Get("name")))
		source := "manual"
		if name == "" {
			name, source = emptyChatTitle, "pending"
		}
		now := j.Number(q.Get("now"))
		if !followUpFinite(now) {
			return nil, fmt.Errorf("Invalid conversation time")
		}
		if row != nil {
			metadata := obj(obj(row.Get("chat")).Get("metadata"))
			if !truth(q.Get("recovering")) || metadata.Get("created_at") != float64(int64(num(now)/1000)*1000) {
				return nil, fmt.Errorf("Conversation already exists")
			}
			return mutationResult(true, []any{id}), a.stateConfirm(directory, row)
		}
		// A deleted ID is a durable receipt, never an empty slot for recreation.
		if raw, err := Read(directory, id); err != nil {
			return nil, stateStorage(err)
		} else if raw != nil {
			return nil, fmt.Errorf("Conversation was deleted")
		}
		chat := New("metadata", New("format", 2, "id", id, "name", name, "name_source", source, "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", New()), "messages", []any{})
		return mutationResult(true, []any{id}), a.mutationSave(directory, nil, chat)
	}
	if row == nil {
		if command == "delete" && truth(q.Get("recovering")) {
			if a.deletedConversation(directory, id) != "" || str(q.Get("observed")) != "" {
				return a.deleteConversation(directory, id)
			}
			raw, err := Read(directory, id)
			if err != nil {
				return nil, stateStorage(err)
			}
			if truth(obj(obj(obj(raw.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
				if err := a.stateConfirm(directory, raw); err != nil {
					return nil, err
				}
				result := mutationResult(true, []any{id})
				result.Set("clearCaches", true)
				return result, nil
			}
		}
		if str(q.Get("observed")) != "" && a.deletedConversation(directory, id) == "" {
			raw, err := Read(directory, id)
			if err != nil {
				return nil, stateStorage(err)
			}
			if !truth(obj(obj(obj(raw.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
				return nil, stateStorage(fmt.Errorf("Conversation is unavailable; restore its accepted work before retrying"))
			}
		}
		if command == "replace" || command == "clear" || command == "delete" {
			return mutationResult(false, []any{}), nil
		}
		if command == "privacy" {
			result := New("value", false)
			switch obj(q.Get("plan")).Get("change") {
			case "unlock":
				result.Set("value", "not_found")
			case "lock":
				result.Set("value", nil)
			}
			return mutationResult(result, []any{}), nil
		}
		return mutationResult(nil, []any{}), nil
	}
	if command == "history-target" {
		cutoff, err := mutationQueueCutoff(obj(row.Get("chat")))
		if err != nil {
			return nil, stateStorage(err)
		}
		target := mutationObservation(row).Merge(New("cutoff", cutoff))
		if truth(q.Get("deleting")) {
			path, err := Path(directory, id)
			if err != nil {
				return nil, stateStorage(err)
			}
			target.Set("deletionPath", path)
			a.rememberDeletedQueue(directory, obj(row.Get("chat")))
		}
		return mutationResult(target, []any{}), nil
	}
	chat := obj(row.Get("chat"))
	if command != "title-input" {
		chat = obj(clone(chat))
	}
	metadata := obj(chat.Get("metadata"))
	if command == "replace" || command == "clear" || command == "delete" {
		return a.mutationHistory(directory, row, chat)
	}
	if command == "append" {
		return a.mutationAppend(directory, row, chat)
	}
	if command == "privacy" {
		return a.privacyApply(directory, row, chat)
	}
	if command == "session-update" {
		return a.mutationMetadata(directory, row, chat)
	}
	if command == "title-input" {
		if metadata.Get("name_source") != "pending" && metadata.Get("name_source") != "fallback" {
			return mutationResult(nil, []any{}), nil
		}
		opening := []any{}
		users := []string{}
		for _, value := range arr(chat.Get("messages")) {
			message := obj(value)
			if message.Get("role") != "user" && message.Get("role") != "assistant" {
				continue
			}
			text := sliceUTF16(displayChatContent(message.Get("content")), 0, 2000)
			if text == "" {
				continue
			}
			opening = append(opening, New("role", message.Get("role"), "text", text))
			if message.Get("role") == "user" {
				users = append(users, text)
			}
			if len(opening) == 8 {
				break
			}
		}
		if len(users) == 0 || len(users) == 1 && waitForChatTitle(users[0]) {
			return mutationResult(nil, []any{}), nil
		}
		return mutationResult(opening, []any{}), nil
	}
	if command != "title-generated" {
		return nil, fmt.Errorf("Unknown conversation mutation")
	}
	title := generatedChatTitle(str(q.Get("text")))
	if title == nil {
		return mutationResult(nil, []any{}), nil
	}
	if truth(q.Get("recovering")) && metadata.Get("name_source") == "generated" && metadata.Get("name") == title {
		return mutationResult(title, []any{id}), a.stateConfirm(directory, row)
	}
	if metadata.Get("name_source") != "pending" && metadata.Get("name_source") != "fallback" {
		return mutationResult(nil, []any{}), nil
	}
	metadata.Set("name", title)
	metadata.Set("name_source", "generated")
	return mutationResult(title, []any{id}), a.mutationSave(directory, row, chat)
}
