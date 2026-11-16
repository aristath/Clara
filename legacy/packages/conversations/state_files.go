package conversations

import (
	"errors"
	"path/filepath"
)

type stateStorageError struct{ error }

func (e *stateStorageError) Unwrap() error { return e.error }

func stateStorage(err error) error {
	if err == nil {
		return nil
	}
	return &stateStorageError{err}
}

func (a *autonomyRequest) stateRead(directory, id string) (*Object, error) {
	if !idPattern.MatchString(id) {
		return nil, errors.New("Invalid conversation ID")
	}
	if err := a.directory(directory); err != nil {
		return nil, stateStorage(err)
	}
	row, err := Read(directory, id)
	if err == nil && truth(obj(obj(obj(row.Get("chat")).Get("metadata")).Get("meta")).Get("deleted")) {
		return nil, nil
	}
	if err == nil {
		path := filepath.Join(directory, id+".md")
		files := a.guard.Ensure("files")
		if row != nil && (!files.Has(path) || id == notificationsID) {
			files.Set(path, true)
		}
		recoveringDelete := a.q.Get("action") == "mutation" && a.q.Get("command") == "delete" && truth(a.q.Get("recovering")) && str(a.q.Get("observed")) != ""
		// The availability query withholds advanced capabilities during an outage.
		// Actual authorization and mutations retain the missing source for repair.
		capabilityQuery := a.q.Get("action") == "tool-policy" && a.q.Get("command") == "advanced"
		if row == nil && files.Has(path) && a.deletedConversation(directory, id) == "" && !recoveringDelete && !capabilityQuery {
			return nil, stateStorage(errors.New("Conversation metadata is unavailable; restore the record before resuming"))
		}
	}
	return row, stateStorage(err)
}

func (a *autonomyRequest) stateSave(directory string, row, chat *Object) error {
	if err := a.directory(directory); err != nil {
		return stateStorage(err)
	}
	obj(obj(chat.Get("metadata")).Get("meta")).Del("related_memories")
	a.changed, a.retry = true, true
	_, err := Write(directory, chat, row == nil, "", str(row.Get("fingerprint")))
	if err == nil {
		err = a.directory(directory)
	}
	return stateStorage(err)
}

func (a *autonomyRequest) stateConfirm(directory string, row *Object) error {
	if row == nil {
		return nil
	}
	if err := a.directory(directory); err != nil {
		return stateStorage(err)
	}
	metadata := obj(obj(row.Get("chat")).Get("metadata"))
	err := ConfirmPublication(directory, str(metadata.Get("id")))
	if err == nil {
		err = Place(directory, metadata)
	}
	return stateStorage(err)
}

func (a *autonomyRequest) chatDirectories(directory string) error {
	paths, err := roots(directory)
	if err != nil {
		return stateStorage(err)
	}
	for _, path := range paths {
		if err := a.directory(path); err != nil {
			return stateStorage(err)
		}
	}
	return nil
}
