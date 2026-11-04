package conversations

import "errors"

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
