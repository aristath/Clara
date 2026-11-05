package playbooks

import (
	"errors"
	"fmt"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
)

// Existing per-run checkpoints keep their plain string-map file. Publication
// and deletion use shared storage; repeating either confirms the same outcome.
func runStateRequest(q *Object) (any, error) {
	path := text(q.Get("path"))
	switch q.Get("op") {
	case "read":
		raw, err := storage.ReadFile(path)
		if os.IsNotExist(err) && q.Get("required") != true {
			return j.New(), nil
		}
		if err != nil {
			return nil, err
		}
		value, err := j.Decode(raw)
		if err != nil {
			return nil, err
		}
		state, ok := value.(*Object)
		if !ok {
			return nil, fmt.Errorf("Playbook state file must be a JSON object of string values: %s", path)
		}
		for _, key := range state.Keys() {
			if _, ok := state.Get(key).(string); !ok {
				return nil, fmt.Errorf("Playbook state file must be a JSON object of string values: %s", path)
			}
		}
		return state, nil
	case "write":
		if err := storage.MkdirAll(filepath.Dir(path), 0777); err != nil {
			return nil, err
		}
		_, err := storage.ReplaceFile(path, []byte(text(q.Get("text"))), 0666)
		return nil, err
	case "remove":
		directory, err := storage.CanonicalPath(filepath.Dir(path))
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if err = storage.Unlink(filepath.Join(directory, filepath.Base(path))); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		return nil, storage.FlushDirectory(directory, (*os.File).Sync)
	default:
		return nil, errors.New("Unknown playbook state operation")
	}
}
