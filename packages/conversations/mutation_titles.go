package conversations

import "fmt"

// Freeze only the title repairs being attempted, so a lost reply can confirm
// those same publications without repairing unrelated chats or losing the count.
func (a *autonomyRequest) mutationTitleRepairs(directory string) (any, error) {
	if a.q.Get("command") == "title-repairs" {
		files, err := scanFiles(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
		targets := []any{}
		for _, value := range files {
			id := str(obj(value).Get("id"))
			row, err := a.stateRead(directory, id)
			if err != nil || row == nil {
				continue // Isolate damaged conversations; naming must never repair them.
			}
			chat := obj(row.Get("chat"))
			if message := firstUserMessage(chat); obj(chat.Get("metadata")).Get("name_source") == "pending" && message != nil {
				targets = append(targets, New("id", id, "observed", row.Get("fingerprint"), "name", fallbackChatTitle(displayChatContent(message.Get("content")))))
			}
		}
		return mutationResult(targets, []any{}), nil
	}
	changed := []any{}
	for _, value := range arr(a.q.Get("targets")) {
		target := obj(value)
		id := str(target.Get("id"))
		row, err := a.stateRead(directory, id)
		if err != nil {
			return nil, err
		}
		if row == nil {
			raw, err := Read(directory, id)
			if err != nil {
				return nil, stateStorage(err)
			}
			if truth(obj(obj(obj(raw.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
				continue
			}
			return nil, stateStorage(fmt.Errorf("Title repair conversation is unavailable; restore it before retrying"))
		}
		chat := obj(clone(row.Get("chat")))
		metadata := obj(chat.Get("metadata"))
		if row.Get("fingerprint") == target.Get("observed") && metadata.Get("name_source") == "pending" {
			metadata.Set("name", target.Get("name"))
			metadata.Set("name_source", "fallback")
			if err := a.mutationSave(directory, row, chat); err != nil {
				return nil, err
			}
		} else if truth(a.q.Get("recovering")) && metadata.Get("name_source") == "fallback" && metadata.Get("name") == target.Get("name") {
			if err := a.stateConfirm(directory, row); err != nil {
				return nil, err
			}
		} else {
			continue // A manual rename or a changed opening exchange wins.
		}
		changed = append(changed, id)
	}
	return mutationResult(len(changed), changed), nil
}
