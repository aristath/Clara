package conversations

import j "github.com/aristath/go-storage/jsonvalue"

// Pending input is a shared observation; each policy decides whether to wait or
// cancel. The canonical file supplies ownership when an older receipt omits it.
// through excludes user messages already incorporated into a follow-up's source;
// negative infinity includes every receipt for background completion checks.
func pendingChatInput(chat *Object, through float64) (bool, error) {
	queue := obj(chat.Get("state")).Get("queue")
	if queue != nil && obj(queue) == nil {
		return false, jobStorage("Conversation input queue is unreadable; recovery will retry")
	}
	pending := false
	id := obj(chat.Get("metadata")).Get("id")
	for _, v := range obj(queue).Values() {
		row := obj(v)
		switch row.Get("status") {
		case "queued", "running":
			if row.Get("session_id") != nil && row.Get("session_id") != id {
				return false, jobStorage("Conversation input ownership is unreadable; recovery will retry")
			}
			if value := row.Get("message_id"); value != nil {
				messageID := j.Number(value)
				if !safeInt(messageID) {
					return false, jobStorage("Conversation input message is unreadable; recovery will retry")
				}
				if num(messageID) <= through {
					continue
				}
			}
			pending = true
		case "done", "failed":
		default:
			return false, jobStorage("Conversation input receipt is unreadable; recovery will retry")
		}
	}
	return pending, nil
}

// sessionWork observes the existing action ledger, including retired receipts
// whose completion times still anchor delayed conversation work.
func (s *jobStore) sessionWork(session string, since float64) ([]any, bool, error) {
	rows, err := s.sessionJobs(session)
	if err != nil {
		return nil, false, err
	}
	seen := map[string]bool{}
	for _, value := range rows {
		seen[str(obj(value).Get("id"))] = true
	}
	document, err := Read(s.files.chats, session)
	if err != nil {
		return nil, false, err
	}
	if document == nil {
		return nil, false, jobStorage("Conversation work is unavailable; recovery will retry")
	}
	for _, actions := range actionMaps(obj(document.Get("chat"))) {
		for _, id := range actions.Keys() {
			row, err := parseJob(obj(actions.Get(id)).Get("meta"))
			if err != nil {
				return nil, false, err
			}
			if row.Get("id") != id || obj(row.Get("owner")).Get("sessionId") != session {
				return nil, false, jobStorage("Conflicting action ownership or identity")
			}
			if seen[id] {
				continue
			}
			rows = append(rows, jobMetadata(row))
			seen[id] = true
		}
	}
	selected := []any{}
	pending := false
	for _, value := range rows {
		row := obj(value)
		if num(row.Get("createdAt")) < since {
			continue
		}
		current, err := s.files.get(str(row.Get("id")))
		if err != nil {
			return nil, false, err
		}
		event := obj(current.Get("event")).Get("status")
		pending = pending || !jobTerminal(row) || (row.Get("deliveredAt") == nil && row.Get("status") != "cancelled") || event == "queued" || event == "running"
		selected = append(selected, value)
	}
	return selected, pending, nil
}
