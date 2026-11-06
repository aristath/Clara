package conversations

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"slices"

	j "github.com/aristath/go-storage/jsonvalue"
)

func toolString(args *Object, field string, required bool) (string, error) {
	text, ok := args.Get(field).(string)
	if !ok {
		return "", &toolArgumentError{"string_required", field}
	}
	if required && j.Trim(text) == "" {
		return "", &toolArgumentError{"field_required", field}
	}
	return text, nil
}

func (a *autonomyRequest) writeChatFileTool() (any, error) {
	directory := str(a.q.Get("directory"))
	if plan := obj(a.q.Get("plan")); plan != nil {
		if err := a.chatDirectories(directory); err != nil {
			return nil, err
		}
		id := str(plan.Get("id"))
		current, err := Raw(directory, id)
		if err != nil {
			return nil, stateStorage(err)
		}
		if a.q.Get("recovering") == true && current.Get("sha256") == plan.Get("publishedSha") {
			if err := ConfirmPublication(directory, id); err != nil {
				return nil, stateStorage(err)
			}
			if err := Place(directory, obj(obj(plan.Get("chat")).Get("metadata"))); err != nil {
				return nil, stateStorage(err)
			}
		} else {
			if _, err := a.toolChatTarget(str(plan.Get("path"))); err != nil {
				return nil, err
			}
			if a.q.Get("running") == true {
				return nil, errors.New("Finish or stop the active run before editing its conversation file")
			}
			if current.Get("sha256") != plan.Get("expectedSha") {
				return nil, historyConflict("Conversation changed; read the current file before editing")
			}
			if _, err := a.toolUniqueMessageIDs(obj(plan.Get("chat")), id); err != nil {
				return nil, err
			}
			// The single canonical allocator and writer keep their existing
			// collision, revision, cleanup and publication behavior.
			if _, err := runStore(New("op", "seed-ids", "directory", directory, "highWater", plan.Get("highWater"))); err != nil {
				return nil, stateStorage(err)
			}
			path, err := Path(directory, id)
			if err != nil {
				return nil, err
			}
			observed, err := Fingerprint(path)
			if err != nil {
				return nil, stateStorage(err)
			}
			a.changed, a.retry = true, true
			if _, err := Write(directory, obj(plan.Get("chat")), false, str(plan.Get("expectedSha")), observed, plan.Get("notify") == true, true); err != nil {
				return nil, stateStorage(err)
			}
		}
		if err := a.directory(directory); err != nil {
			return nil, stateStorage(err)
		}
		return plan.Get("saved"), nil
	}
	args := obj(a.q.Get("args"))
	chosen, err := a.toolChatTarget(str(args.Get("path")))
	if err != nil {
		return nil, err
	}
	if a.q.Get("running") == true {
		return nil, errors.New("Finish or stop the active run before editing its conversation file")
	}
	id := str(chosen.Get("id"))
	previous, err := Raw(directory, id)
	if err != nil {
		return nil, err
	}
	expected, err := toolString(args, "expected_sha256", true)
	if err != nil {
		return nil, err
	}
	if expected != previous.Get("sha256") {
		return nil, errors.New("Conversation changed; read the current file before editing")
	}
	content, err := toolString(args, "content", false)
	if err != nil {
		return nil, err
	}
	chat, err := Parse(content)
	if err != nil {
		return nil, err
	}
	if args.Has("message_id") {
		messages := arr(chat.Get("messages"))
		if !safeInt(args.Get("message_id")) || len(messages) != 1 || obj(messages[0]).Get("id") != args.Get("message_id") {
			return nil, errors.New("A targeted edit must contain exactly the selected message")
		}
		row, err := a.stateRead(directory, id)
		if err != nil {
			return nil, err
		}
		current := obj(clone(obj(row.Get("chat"))))
		index := slices.IndexFunc(arr(current.Get("messages")), func(value any) bool { return obj(value).Get("id") == args.Get("message_id") })
		if index < 0 {
			return nil, errors.New("Message not found")
		}
		arr(current.Get("messages"))[index] = messages[0]
		chat = current
	}
	if obj(chat.Get("metadata")).Get("id") != id {
		return nil, errors.New("Cannot change conversation identity")
	}
	high, err := a.toolUniqueMessageIDs(chat, id)
	if err != nil {
		return nil, err
	}
	row, err := Read(directory, id)
	damaged := err != nil
	if err != nil {
		metadata, parseErr := ParseMetadata(str(previous.Get("text")))
		if parseErr != nil {
			return nil, parseErr
		}
		row = New("chat", New("metadata", metadata))
	}
	notify := a.q.Get("notify") != false
	prepared, err := prepareDocumentWrite(chat, row, notify, true)
	if err != nil {
		return nil, err
	}
	changes := mutationHistoryResult(obj(row.Get("chat")), chat, prepared.persisted)
	if damaged && notify {
		changes.Set("clearCaches", true)
	}
	if !notify {
		changes.Del("invalidateContext")
		changes.Del("readUpdated")
	}
	destination, err := filepath.Rel(directory, conversationDestination(directory, obj(prepared.persisted.Get("metadata"))))
	if err != nil {
		return nil, err
	}
	saved := New("result", New("ok", true, "text", "Conversation file saved.", "data", New("path", destination)), "fields", New("directory", directory, "sessionId", id, "updateReadState", notify), "changes", changes)
	return New("command", "chat_write_file", "directory", directory, "path", chosen.Get("path"), "id", id, "chat", chat, "expectedSha", expected, "publishedSha", fmt.Sprintf("%x", sha256.Sum256([]byte(j.UTF8(prepared.text)))), "highWater", high, "notify", notify, "saved", saved), nil
}

func (a *autonomyRequest) toolUniqueMessageIDs(chat *Object, id string) (float64, error) {
	ids := map[float64]bool{}
	high := float64(0)
	for _, value := range arr(chat.Get("messages")) {
		mid := num(obj(value).Get("id"))
		ids[mid] = true
		high = max(high, mid)
	}
	documents, err := a.toolChatDocuments()
	if err != nil {
		return 0, err
	}
	for _, other := range documents {
		if obj(other.Get("metadata")).Get("id") == id {
			continue
		}
		for _, value := range arr(other.Get("messages")) {
			if ids[num(obj(value).Get("id"))] {
				return 0, errors.New("Message IDs must be unique across conversations")
			}
		}
	}
	return high, nil
}
