package conversations

import (
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
)

var readerHash = regexp.MustCompile(`^[a-f0-9]{64}$`)

// ValidReader is shared by context projection and the retained reader tool.
// It describes the existing bookmark inside the canonical chat document.
func ValidReader(reader *Object) bool {
	if reader == nil || reader.Get("version") != float64(1) || !isString(reader.Get("sessionId")) {
		return false
	}
	messages, ok := reader.Get("messages").([]any)
	if !ok {
		return false
	}
	for _, entry := range messages {
		message := obj(entry)
		if !safeInt(message.Get("id")) || num(message.Get("id")) <= 0 || !readerHash.MatchString(str(message.Get("hash"))) {
			return false
		}
	}
	validPosition := func(position *Object) bool {
		return safeInt(position.Get("index")) && num(position.Get("index")) >= 0 && num(position.Get("index")) <= float64(len(messages)) && safeInt(position.Get("offset")) && num(position.Get("offset")) >= 0
	}
	return validPosition(reader) && (!truth(reader.Get("previous")) || validPosition(obj(reader.Get("previous"))))
}

func (a *autonomyRequest) workingMemory() (any, error) {
	directory, id := str(a.q.Get("directory")), str(a.q.Get("sessionId"))
	row, err := a.stateRead(directory, id)
	if err != nil {
		return nil, err
	}
	chat := obj(row.Get("chat"))
	switch a.q.Get("command") {
	case "read":
		return str(chat.Get("note")), nil
	case "prepare-write", "write", "write-prepared":
		if chat == nil {
			return nil, errors.New("Conversation not found")
		}
		content, ok := a.q.Get("content").(string)
		if !ok {
			return nil, errors.New("Conversation memory content must be text")
		}
		if a.q.Get("command") == "prepare-write" {
			return a.q.Without("op", "action", "guard").Merge(New("command", "write-prepared", "content", j.UTF8(content), "previousNote", str(chat.Get("note")))), nil
		}
		if a.q.Get("command") == "write-prepared" {
			if a.q.Get("recovering") == true && str(chat.Get("note")) == content {
				return nil, a.stateConfirm(directory, row)
			}
			if str(chat.Get("note")) != str(a.q.Get("previousNote")) {
				return nil, historyConflict("Conversation memory changed while this update was pending; newer content was preserved")
			}
		}
		chat = obj(clone(chat))
		chat.Set("note", content)
		// A note-only edit preserves all unrelated metadata and state.
		a.changed, a.retry = true, true
		_, err := Write(directory, chat, false, "", str(row.Get("fingerprint")))
		if err == nil {
			err = a.directory(directory)
		}
		return nil, stateStorage(err)
	}
	return nil, errors.New("Unknown conversation memory operation")
}
