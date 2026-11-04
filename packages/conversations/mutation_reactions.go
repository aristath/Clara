package conversations

import (
	"fmt"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (a *autonomyRequest) mutationReaction(directory string) (any, error) {
	q := a.q
	files := []any{New("id", q.Get("sessionId"))}
	if str(q.Get("sessionId")) == "" {
		var err error
		files, err = scanFiles(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
	}
	var unavailable error
	for _, value := range files {
		id := str(obj(value).Get("id"))
		row, err := a.stateRead(directory, id)
		if err != nil {
			unavailable = err
			continue
		}
		if row == nil && str(q.Get("observed")) != "" {
			raw, err := Read(directory, id)
			if err != nil {
				return nil, stateStorage(err)
			}
			if !truth(obj(obj(obj(raw.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
				return nil, stateStorage(fmt.Errorf("Reaction conversation is unavailable; restore it before retrying"))
			}
		}
		chat := obj(row.Get("chat"))
		message := messageByID(chat, j.Number(q.Get("messageId")))
		if message == nil {
			continue
		}
		if q.Get("command") == "reaction-target" {
			return mutationResult(New("sessionId", id, "observed", row.Get("fingerprint")), []any{}), nil
		}
		if q.Get("command") == "reaction-read" {
			var result any
			if truth(message.Get("reaction")) {
				result = New("type", message.Get("reaction"))
			}
			return mutationResult(result, []any{}), nil
		}
		chat = obj(clone(chat))
		message = messageByID(chat, j.Number(q.Get("messageId")))
		now := j.Number(q.Get("now"))
		if !followUpFinite(now) {
			return nil, fmt.Errorf("Invalid conversation time")
		}
		if observed := str(q.Get("observed")); observed != "" && observed != row.Get("fingerprint") {
			matched := truth(q.Get("remove")) && !message.Has("reaction") || !truth(q.Get("remove")) && message.Get("reaction") == q.Get("type") && message.Get("reaction_created_at") == float64(int64(num(now)/1000)*1000)
			if !truth(q.Get("recovering")) || !matched {
				return nil, errConversationChanged
			}
			return mutationResult(true, []any{id}), a.stateConfirm(directory, row)
		}
		if truth(q.Get("remove")) {
			message.Del("reaction")
		} else {
			message.Set("reaction", q.Get("type"))
			message.Set("reaction_created_at", now)
			message.Set("reaction_processed", false)
		}
		obj(chat.Get("metadata")).Set("updated_at", now)
		return mutationResult(true, []any{id}), a.mutationSave(directory, row, chat)
	}
	if unavailable != nil {
		return nil, stateStorage(fmt.Errorf("Message lookup is incomplete; restore unreadable conversations before retrying: %w", unavailable))
	}
	var missing any = false
	if q.Get("command") != "reaction" {
		missing = nil
	}
	return mutationResult(missing, []any{}), nil
}
