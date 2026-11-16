package conversations

import "fmt"

// Documents visits canonical chats through the same owner as edits and deletes.
// Read-only scans need neither a second store nor a checkpoint for every row.
func (o *Owner) Documents(directory string, visit func(*Object) error) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.capturePush()
	defer o.syncPushGuard(false)
	if o.guard == nil {
		o.guard = New("directories", New(), "files", New())
	}
	known := len(obj(o.guard.Get("directories")).Keys())
	defer func() {
		if len(obj(o.guard.Get("directories")).Keys()) != known {
			o.version++
			o.restored = true
		}
	}()
	guard := &autonomyRequest{guard: o.guard}
	if err := guard.chatDirectories(directory); err != nil {
		return err
	}
	files, err := Files(directory)
	if err != nil {
		return err
	}
	for _, file := range files {
		id := str(obj(file).Get("id"))
		row, err := Read(directory, id)
		if err != nil {
			return err
		}
		if row == nil {
			return fmt.Errorf("Conversation %s became unavailable during reference inspection", id)
		}
		if err := visit(obj(row.Get("chat"))); err != nil {
			return err
		}
	}
	return guard.chatDirectories(directory)
}
