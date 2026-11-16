package conversations

import (
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

type mutationConflict struct{ error }

func historyConflict(message string) error { return &mutationConflict{fmt.Errorf("%s", message)} }

func mutationQueueCutoff(chat *Object) (float64, error) {
	rows, err := queueRows(chat)
	if err != nil {
		return 0, err
	}
	cutoff := queueCutoff(chat)
	if !safeInt(cutoff) || cutoff < 0 {
		return 0, fmt.Errorf("Conversation history cutoff is unreadable; restore it before editing")
	}
	for _, row := range rows {
		cutoff = max(cutoff, num(row.Get("id")))
	}
	return cutoff, nil
}

func mutationHistoryResult(before, proposed, after *Object) *Object {
	id := obj(after.Get("metadata")).Get("id")
	result := mutationResult(true, []any{id})
	if !j.DeepEqual(obj(proposed.Get("state")).Get("read"), obj(after.Get("state")).Get("read")) {
		result.Set("readUpdated", []any{id})
	}
	oldFinal := map[string]bool{}
	for _, value := range arr(before.Get("messages")) {
		message := obj(value)
		if message.Get("state") != "final" {
			continue
		}
		oldFinal[string(Encode(message.Get("id")))] = true
		next := messageByID(after, message.Get("id"))
		changed := next == nil || MessageContextSource(4, message) != MessageContextSource(4, next)
		if changed {
			result.Set("invalidateContext", true)
		}
	}
	for _, value := range arr(after.Get("messages")) {
		message := obj(value)
		if message.Get("state") == "final" && !oldFinal[string(Encode(message.Get("id")))] {
			result.Set("finalized", []any{id})
			break
		}
	}
	return result
}
func mutationReplacementMatches(chat, q *Object) bool {
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	if !meta.Has("history_queue_cutoff") || num(metadata.Get("updated_at")) < float64(int64(num(j.Number(q.Get("now")))/1000)*1000) {
		return false
	}
	rows, err := queueRows(chat)
	if err != nil {
		return false
	}
	cutoff := queueCutoff(chat)
	if !safeInt(cutoff) || cutoff < 0 {
		return false
	}
	if q.Has("cutoff") && cutoff < num(j.Number(q.Get("cutoff"))) {
		return false
	}
	for _, row := range rows {
		if row.Get("status") != "done" && num(row.Get("id")) <= cutoff {
			return false
		}
	}
	current, input := arr(chat.Get("messages")), arr(q.Get("messages"))
	if q.Get("command") == "clear" {
		input = nil
	}
	for _, value := range obj(chat.Get("actions")).Values() {
		meta := obj(obj(value).Get("meta"))
		if (q.Get("command") == "clear" || actionMessageMissing(chat, meta)) && (jobPending(meta) && !truth(meta.Get("cancelRequested")) || meta.Get("event") != nil) {
			return false
		}
	}
	if len(current) != len(input) {
		return false
	}
	for index, value := range input {
		wanted, saved := obj(value), obj(current[index])
		if wanted.Get("role") != saved.Get("role") {
			return false
		}
		if wanted.Has("id") {
			if j.Number(wanted.Get("id")) != saved.Get("id") {
				return false
			}
		} else if string(Encode(queueContent(wanted.Get("content")))) != string(Encode(queueContent(saved.Get("content")))) {
			return false
		}
	}
	return true
}
func (a *autonomyRequest) mutationHistory(directory string, row, chat *Object) (any, error) {
	q, before := a.q, obj(row.Get("chat"))
	command := str(q.Get("command"))
	id := str(obj(chat.Get("metadata")).Get("id"))
	if truth(q.Get("foreground")) && parseAutonomyMetadata(string(Encode(obj(obj(chat.Get("metadata")).Get("meta"))))) != nil {
		return mutationResult(false, []any{}), nil
	}
	if command == "replace" && truth(q.Get("running")) {
		return nil, historyConflict("Stop the active reply before editing this conversation")
	}
	if reservation := str(q.Get("reservation")); command == "delete" && reservation != "" {
		if obj(a.guard.Get("deleting")).Get(deletionKey(directory, id)) != reservation {
			return nil, historyConflict("Conversation deletion reservation is unavailable; retry its retained operation")
		}
		q.Set("observed", row.Get("fingerprint"))
	}
	if mutationSourceChanged(q, row) {
		if command != "delete" && truth(q.Get("recovering")) && mutationReplacementMatches(chat, q) {
			if err := a.stateConfirm(directory, row); err != nil {
				return nil, err
			}
			result := mutationResult(true, []any{id})
			result.Set("clearCaches", true)
			if obj(chat.Get("state")).Get("read") != nil {
				result.Set("readUpdated", []any{id})
			}
			for index, value := range arr(chat.Get("messages")) {
				message := obj(value)
				if message.Get("state") == "final" && str(message.Get("request_id")) == str(q.Get("intentId"))+":row:"+string(Encode(float64(index))) {
					result.Set("finalized", []any{id})
				}
			}
			return result, nil
		}
		return nil, historyConflict("Conversation changed; refresh it before editing")
	}
	cutoff, err := mutationQueueCutoff(chat)
	if err != nil {
		return nil, stateStorage(err)
	}
	if q.Has("cutoff") {
		value := j.Number(q.Get("cutoff"))
		if !safeInt(value) || num(value) < 0 {
			return nil, fmt.Errorf("Invalid history cutoff observation")
		}
		cutoff = max(cutoff, num(value))
	}
	now := j.Number(q.Get("now"))
	if !followUpFinite(now) {
		return nil, fmt.Errorf("Invalid conversation time")
	}
	if command == "delete" {
		a.rememberDeletedQueue(directory, before)
		return a.deleteConversation(directory, id)
	} else if command == "clear" {
		chat.Set("messages", []any{})
		meta := obj(obj(chat.Get("metadata")).Get("meta"))
		meta.Del("chat_queue")
		meta.Set("history_queue_cutoff", cutoff)
		obj(chat.Get("metadata")).Set("updated_at", now)
	} else {
		previous := []any{}
		for _, value := range arr(chat.Get("messages")) {
			if obj(value).Get("state") == "final" {
				previous = append(previous, value)
			}
		}
		var last any
		if len(previous) > 0 {
			last = obj(previous[len(previous)-1]).Get("id")
		}
		if q.Has("expectedLastMessageId") && q.Get("expectedLastMessageId") != last {
			return nil, historyConflict("Conversation changed; refresh it before editing")
		}
		request := str(q.Get("intentId"))
		if request == "" {
			return nil, fmt.Errorf("History request identity is required")
		}
		replacement := []any{}
		matching := true
		for index, value := range arr(q.Get("messages")) {
			wanted := obj(value)
			var original *Object
			if index < len(previous) {
				original = obj(previous[index])
			}
			content := queueContent(wanted.Get("content"))
			if wanted.Has("id") {
				if !matching || original.Get("id") != j.Number(wanted.Get("id")) || original.Get("role") != wanted.Get("role") {
					return nil, historyConflict("Retained messages changed; refresh the conversation before editing")
				}
				replacement = append(replacement, original)
				continue
			}
			if matching && original != nil && original.Get("role") == wanted.Get("role") && string(Encode(original.Get("content"))) == string(Encode(content)) {
				replacement = append(replacement, original)
				continue
			}
			matching = false
			messageID, err := runStore(New("op", "next-id", "directory", directory))
			if err != nil {
				return nil, stateStorage(err)
			}
			replacement = append(replacement, New("id", messageID, "session_id", id, "role", wanted.Get("role"), "content", content, "created_at", now, "state", "final", "finalized_at", now, "request_id", request+":row:"+string(Encode(float64(index)))))
		}
		chat.Set("messages", replacement)
		obj(obj(chat.Get("metadata")).Get("meta")).Set("history_queue_cutoff", cutoff)
		obj(chat.Get("metadata")).Set("updated_at", now)
		metadata := obj(chat.Get("metadata"))
		if first := firstUserMessage(New("messages", q.Get("messages"))); first != nil && metadata.Get("name_source") == "pending" {
			metadata.Set("name", fallbackChatTitle(displayChatContent(first.Get("content"))))
			metadata.Set("name_source", "fallback")
		}
	}
	if command == "clear" || command == "delete" {
		for _, action := range obj(chat.Get("actions")).Values() {
			removeActionContext(obj(obj(action).Get("meta")))
		}
	}
	if err := a.mutationSave(directory, row, chat); err != nil {
		return nil, err
	}
	saved, err := Read(directory, id)
	if err != nil || saved == nil {
		if err == nil {
			err = fmt.Errorf("Edited conversation is unavailable; restore it before retrying")
		}
		return nil, stateStorage(err)
	}
	result := mutationHistoryResult(before, chat, obj(saved.Get("chat")))
	if command == "delete" || command == "clear" {
		result.Set("clearCaches", true)
	}
	return result, nil
}
