package conversations

import (
	"errors"
	"math"

	j "github.com/aristath/go-storage/jsonvalue"
)

const notificationsID = "system_notifications"

func (a *autonomyRequest) notificationMessages(directory string) ([]any, error) {
	row, err := a.stateRead(directory, notificationsID)
	if err != nil {
		return nil, err
	}
	messages := []any{}
	for _, value := range arr(obj(row.Get("chat")).Get("messages")) {
		message := obj(value)
		if message.Get("state") == "final" && message.Get("role") == "assistant" {
			messages = append(messages, message)
		}
	}
	return messages, nil
}
func (a *autonomyRequest) notificationPost() (any, error) {
	directory, text := str(a.q.Get("directory")), j.Trim(str(a.q.Get("message")))
	if text == "" {
		return nil, errors.New("Notification message is required")
	}
	now := j.Number(a.q.Get("now"))
	if !safeInt(now) || num(now) < 0 {
		return nil, errors.New("Invalid notification time")
	}
	row, err := a.stateRead(directory, notificationsID)
	if err != nil {
		return nil, err
	}
	if a.q.Has("observedDeletion") && a.q.Get("observedDeletion") != a.deletionObservation(directory, notificationsID) {
		return nil, errors.New("Notifications conversation was deleted")
	}
	if row == nil {
		if truth(a.q.Get("recovering")) && str(a.q.Get("observed")) != "" && a.deletedConversation(directory, notificationsID) != "" {
			return nil, errors.New("Notifications conversation was deleted")
		}
		chat := New("metadata", New("format", float64(2), "id", notificationsID, "name", "Notifications", "name_source", "manual", "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", New()), "messages", []any{})
		deleted, failure := Read(directory, notificationsID)
		if failure != nil {
			return nil, stateStorage(failure)
		}
		if deleted != nil {
			if !truth(obj(obj(obj(deleted.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
				a.retry = true
				return nil, stateStorage(errConversationChanged)
			}
			// A new explicit notification may reopen its fixed system channel.
			// A replay of a post accepted before deletion must never do so.
			if truth(a.q.Get("recovering")) && a.q.Get("observed") != deleted.Get("fingerprint") {
				return nil, errors.New("Notifications conversation was deleted")
			}
			previous := obj(deleted.Get("chat"))
			obj(chat.Get("metadata")).Set("revision", obj(previous.Get("metadata")).Get("revision"))
			obj(obj(chat.Get("metadata")).Get("meta")).Set("history_queue_cutoff", queueCutoff(previous))
			for _, key := range []string{"actions", "state"} {
				if previous.Has(key) {
					chat.Set(key, clone(previous.Get(key)))
				}
			}
		}
		if err = a.stateSave(directory, deleted, chat); err != nil {
			return nil, err
		}
		row, err = a.stateRead(directory, notificationsID)
		if err != nil {
			return nil, err
		}
	}
	chat := obj(clone(row.Get("chat")))
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	keys := obj(meta.Get("notification_keys"))
	if keys == nil {
		keys = New()
	} else {
		keys = keys.Copy()
	}
	key := autonomyHash(str(a.q.Get("key")))
	if isNumber(keys.Get(key)) {
		for _, v := range arr(chat.Get("messages")) {
			m := obj(v)
			if !strictEqual(m.Get("id"), keys.Get(key)) {
				continue
			}
			if m.Get("role") != "assistant" || displayChatText(obj(m.Get("content"))) != text {
				return nil, errors.New("Notification idempotency conflict")
			}
			refreshExisting := a.q.Get("refreshExisting") == true && row.Get("fingerprint") == a.q.Get("observed")
			if truth(a.q.Get("recovering")) && !refreshExisting {
				return New("messageId", m.Get("id"), "posted", true), a.stateConfirm(directory, row)
			}
			return New("messageId", m.Get("id"), "posted", false), a.stateSave(directory, row, chat)
		}
	}
	id, err := runStore(New("op", "next-id", "directory", directory))
	if err != nil {
		return nil, stateStorage(err)
	}
	message := New("id", id, "session_id", notificationsID, "role", "assistant", "content", New("version", float64(1), "parts", []any{New("type", "text", "text", text)}), "created_at", now, "state", "final", "finalized_at", now)
	chat.Set("messages", append(arr(chat.Get("messages")), message))
	if token := str(a.q.Get("readToken")); token != "" {
		state := chat.Ensure("state")
		read := obj(state.Get("read"))
		if read == nil {
			read = New("version", 1, "throughId", 0, "pending", New())
			state.Set("read", read)
		}
		read.Ensure("pending").Set(j.String(id), token)
	}
	keys.Set(key, id)
	meta.Set("notification_keys", keys)
	metadata.Set("updated_at", math.Max(num(metadata.Get("updated_at")), num(now)))
	return New("messageId", id, "posted", true), a.stateSave(directory, row, chat)
}
func (a *autonomyRequest) notification() (any, error) {
	switch a.q.Get("command") {
	case "prepare-post":
		row, err := a.stateRead(str(a.q.Get("directory")), notificationsID)
		if err != nil {
			return nil, err
		}
		message := New("role", "assistant", "state", "final", "content", New("version", float64(1), "parts", []any{New("type", "text", "text", j.Trim(str(a.q.Get("message"))))}))
		keys := obj(obj(obj(obj(row.Get("chat")).Get("metadata")).Get("meta")).Get("notification_keys"))
		return New("observed", row.Get("fingerprint"), "observedDeletion", a.deletionObservation(str(a.q.Get("directory")), notificationsID), "readToken", chatRunReplyToken(message), "refreshExisting", keys.Has(autonomyHash(str(a.q.Get("key"))))), nil
	case "post":
		return a.notificationPost()
	case "recent":
		messages, err := a.notificationMessages(str(a.q.Get("directory")))
		if err != nil {
			return nil, err
		}
		out := []any{}
		for _, v := range messages[max(0, len(messages)-5):] {
			m := obj(v)
			out = append(out, New("text", displayChatText(obj(m.Get("content"))), "createdAt", m.Get("created_at")))
		}
		return out, nil
	}
	return a.push()
}
