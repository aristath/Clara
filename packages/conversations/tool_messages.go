package conversations

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
)

// One owner request keeps message selection, privacy and projection under the
// same native writer lock. A concurrent lock/edit cannot split that decision.
func (a *autonomyRequest) readChatMessagesTool() (*Object, error) {
	args, ctx := obj(a.q.Get("args")), obj(a.q.Get("context"))
	archived := a.q.Get("includeArchived")
	fields := a.q
	var err error
	id := j.Trim(str(ctx.Get("sessionId")))
	if id == "" {
		return nil, fmt.Errorf("read_chat_messages requires an active chat session")
	}
	if selected, ok := args.Get("session_id").(string); ok && j.Trim(selected) != "" {
		id = j.Trim(selected)
	}
	fields.Set("sessionId", id)
	session, err := a.storeSession(id)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, fmt.Errorf("Conversation not found")
	}
	locked, err := a.privacyLocked(privacyRow(obj(session)), str(fields.Get("userId")), str(fields.Get("directory")), arr(fields.Get("unlocked")))
	if err != nil {
		return nil, err
	}
	if locked {
		return nil, fmt.Errorf("Session is locked")
	}
	selection, explicit := args.Get("message_ids").([]any)
	explicit = explicit && len(selection) > 0
	ids := []float64{}
	from, to := float64(-1), float64(-1)
	if explicit {
		seen := map[float64]bool{}
		for _, value := range selection {
			n, err := toolMessageInteger(New("message_ids", value), "message_ids", -1, 1, 9007199254740991)
			if err != nil {
				return nil, err
			}
			if !seen[n] {
				seen[n] = true
				ids = append(ids, n)
			}
		}
	} else {
		from, err = toolMessageInteger(args, "from_id", -1, 1, 9007199254740991)
		if err != nil {
			return nil, err
		}
		to, err = toolMessageInteger(args, "to_id", -1, 1, 9007199254740991)
		if err != nil {
			return nil, err
		}
		if from < 0 || to < 0 || from > to {
			return nil, fmt.Errorf("Provide message_ids or an inclusive from_id/to_id range")
		}
	}
	row, err := a.stateRead(str(fields.Get("directory")), id)
	chat := obj(row.Get("chat"))
	if err != nil {
		return nil, err
	}
	rows := []*Object{}
	indexes := map[float64]int{}
	for _, value := range arr(chat.Get("messages")) {
		message := obj(value)
		if message.Get("state") != "final" {
			continue
		}
		mid := num(message.Get("id"))
		indexes[mid] = len(rows)
		rows = append(rows, message)
		if !explicit && mid >= from && mid <= to {
			ids = append(ids, mid)
		}
	}
	if len(ids) == 0 {
		return nil, fmt.Errorf("One or more requested messages do not belong to session '%s'", id)
	}
	for _, mid := range ids {
		if _, ok := indexes[mid]; !ok {
			return nil, fmt.Errorf("One or more requested messages do not belong to session '%s'", id)
		}
	}
	before, err := toolMessageInteger(args, "before", 0, 0, 20)
	if err != nil {
		return nil, err
	}
	after, err := toolMessageInteger(args, "after", 0, 0, 20)
	if err != nil {
		return nil, err
	}
	start, end := len(rows), 0
	for _, mid := range ids {
		start = min(start, indexes[mid])
		end = max(end, indexes[mid])
	}
	start, end = max(0, start-int(before)), min(len(rows), end+int(after)+1)
	texts := []string{}
	messages, messageIDs := []any{}, []any{}
	for _, row := range rows[start:end] {
		content := obj(row.Get("content"))
		texts = append(texts, fmt.Sprintf("Message #%s (%s): %s", j.String(row.Get("id")), str(row.Get("role")), SearchableText(content, archived == true, str(row.Get("role")))))
		messages = append(messages, New("sessionId", id, "messageId", row.Get("id"), "role", row.Get("role"), "createdAt", row.Get("created_at"), "attachments", AttachmentReferences(content)))
		messageIDs = append(messageIDs, row.Get("id"))
	}
	return New("ok", true, "text", strings.Join(texts, "\n\n"), "data", New("messages", messages, "messageIds", messageIDs, "count", len(messages), "sessionId", id)), nil
}

func toolMessageInteger(args *Object, field string, fallback, minimum, maximum float64) (float64, error) {
	if !args.Has(field) {
		return fallback, nil
	}
	value, ok := args.Get(field).(float64)
	if !ok || !j.SafeInteger(value) || value < minimum || value > maximum {
		return 0, fmt.Errorf("%s must be an integer between %s and %s", field, j.String(minimum), j.String(maximum))
	}
	return value, nil
}
