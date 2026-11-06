package conversations

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	storage "github.com/aristath/go-storage"
)

// Only Core's existing in-memory guard remembers removed identities. No chat
// content or deletion file survives the unlink.
func (a *autonomyRequest) deletedConversation(directory, id string) string {
	value := str(obj(a.guard.Get("files")).Get(filepath.Join(directory, id+".md")))
	if strings.HasPrefix(value, "deleted:") {
		return strings.TrimPrefix(value, "deleted:")
	}
	return ""
}

func deletionKey(directory, id string) string {
	if absolute, err := filepath.Abs(directory); err == nil {
		directory = absolute
	}
	return directory + "\x00" + id
}
func deletionAdmission(guard *Object, directory, id string) error {
	if truth(obj(guard.Get("deleting")).Get(deletionKey(directory, id))) {
		return errors.New("Conversation is being deleted")
	}
	return nil
}

func (a *autonomyRequest) rememberDeletedQueue(directory string, chat *Object) {
	rows, _ := queueRows(chat) // The history target already validated these rows.
	for _, row := range rows {
		receipt := row.Copy()
		if !truth(receipt.Get("content_hash")) {
			receipt.Set("content_hash", autonomyHash(str(receipt.Get("content"))))
		}
		receipt.Set("content", `{"version":1,"parts":[]}`)
		receipt.Set("options", "{}")
		receipt.Set("status", "done")
		receipt.Set("error", "Conversation was deleted")
		a.guard.Ensure("deletedQueues").Set(directory+"\x00"+str(receipt.Get("request_id")), receipt)
	}
}

func (a *autonomyRequest) deleteConversation(directory, id string) (any, error) {
	path, err := Path(directory, id)
	if err != nil {
		return nil, stateStorage(err)
	}
	if truth(a.q.Get("recovering")) && a.deletedConversation(directory, id) != "" {
		path = a.deletedConversation(directory, id)
	}
	if original := str(a.q.Get("deletionPath")); truth(a.q.Get("recovering")) && original != "" {
		allowed, err := roots(directory)
		if err != nil {
			return nil, stateStorage(err)
		}
		for _, root := range allowed {
			if original == filepath.Join(root, id+".md") {
				path = original
			}
		}
	}
	if err = a.directory(filepath.Dir(path)); err != nil {
		return nil, stateStorage(err)
	}
	if expected := str(a.q.Get("observed")); expected != "" {
		current, failure := Fingerprint(path)
		if failure != nil && !(truth(a.q.Get("recovering")) && errors.Is(failure, os.ErrNotExist)) {
			return nil, stateStorage(failure)
		}
		if failure == nil && current != expected {
			return nil, historyConflict("Conversation changed; refresh it before deleting")
		}
	}
	a.guard.Ensure("files").Set(filepath.Join(directory, id+".md"), "deleted:"+path)
	a.changed, a.retry = true, true
	if err = storage.RemoveRegular(path, storage.Remove, (*os.File).Sync); err != nil {
		return nil, stateStorage(err)
	}
	for _, key := range a.guard.Ensure("queues").Keys() {
		if strings.HasPrefix(key, directory+"\x00"+id+"\x00") {
			obj(a.guard.Get("queues")).Del(key)
		}
	}
	a.guard.Ensure("deleting").Del(deletionKey(directory, id))
	result := mutationResult(true, []any{id})
	result.Set("clearCaches", true)
	return result, nil
}
