package conversations

import "errors"

// The writer retains receipts when history is discarded. Restoring an older
// snapshot must not revive a completed or deliberately discarded send.
func invalidateQueue(chat, previous *Object) (*Object, error) {
	value := obj(chat.Get("state")).Get("queue")
	if value != nil && obj(value) == nil {
		return nil, errors.New("Conversation queue is unreadable; its accepted work has been preserved")
	}
	queue := obj(value)
	prior := obj(obj(previous.Get("state")).Get("queue"))
	next := chat
	for _, key := range prior.Keys() {
		before := obj(prior.Get(key))
		after := obj(queue.Get(key))
		if before == nil || !isString(before.Get("request_id")) {
			continue
		}
		if after != nil && after.Get("request_id") != before.Get("request_id") {
			return nil, errors.New("Cannot change queue receipt identity")
		}
		if after == nil {
			switch before.Get("status") {
			case "queued", "running", "failed", "done":
			default:
				return nil, errors.New("Conversation queue receipt is unreadable; accepted work has been preserved")
			}
			receipt := before.Copy()
			receipt.Set("status", "done")
			receipt.Set("error", "Conversation history was edited")
			next = queueWithRow(next, receipt)
			continue
		}
		if before.Get("status") == "done" && after.Get("request_id") == before.Get("request_id") && after.Get("status") != "done" {
			next = queueWithRow(next, before)
		}
	}
	for _, key := range obj(obj(next.Get("state")).Get("queue")).Keys() {
		row := obj(obj(obj(next.Get("state")).Get("queue")).Get(key))
		if !safeInt(row.Get("id")) || num(row.Get("id")) < 1 {
			continue
		}
		switch row.Get("status") {
		case "queued", "running", "failed":
		default:
			continue
		}
		if row.Get("session_id") != nil && row.Get("session_id") != obj(next.Get("metadata")).Get("id") {
			continue
		}
		old := messageByID(previous, row.Get("message_id"))
		current := messageByID(next, row.Get("message_id"))
		edited := old.Get("role") == "user" && (current == nil || current.Get("role") != "user" || string(Encode(old.Get("content"))) != string(Encode(current.Get("content"))))
		if num(row.Get("id")) <= queueCutoff(next) || truth(obj(obj(next.Get("metadata")).Get("meta")).Get("deleted")) || edited {
			row = row.Copy()
			row.Set("status", "done")
			row.Set("error", "Conversation history was edited")
			next = queueWithRow(next, row)
		}
	}
	return next, nil
}

// Use the existing deleted-conversation representation, retaining only compact
// send receipts. A retry without a session ID can then find its original send.
func queueDeletedChat(chat *Object) *Object {
	next := New("metadata", clone(chat.Get("metadata")), "messages", []any{})
	metadata := obj(next.Get("metadata"))
	metadata.Set("name", "")
	metadata.Set("meta", New("deleted", true))
	for _, value := range obj(obj(chat.Get("state")).Get("queue")).Values() {
		row := obj(value).Copy()
		row.Set("status", "done")
		row.Set("error", "Conversation history was edited")
		next = queueWithRow(next, row)
	}
	return next
}
