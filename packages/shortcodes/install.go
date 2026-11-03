package shortcodes

import (
	"os"
	"path/filepath"

	storage "github.com/aristath/go-storage"
)

// Installation keeps the existing one-time markers and raw bundled bytes. A
// retried installation confirms earlier publications without replacing edits.
func Install(directory, bundled string) error {
	marker := ".inner-voice-installed"
	names := []string{"inner-thought", "bring-forward", "terminate-session"}
	if err := storage.MkdirAll(directory, 0700); err != nil {
		return err
	}
	markerPath := filepath.Join(directory, marker)
	installed, err := storage.Exists(markerPath)
	if err != nil {
		return err
	}
	if !installed {
		for _, name := range names {
			path := filepath.Join(directory, name+".json")
			exists, err := storage.Exists(path)
			if err != nil {
				return err
			}
			if exists {
				continue
			}
			data, err := storage.ReadFile(filepath.Join(bundled, name+".json"))
			if err != nil {
				return err
			}
			if err = createOnce(path, data); err != nil {
				return err
			}
		}
		if err = createOnce(markerPath, []byte("1\n")); err != nil {
			return err
		}
	} else if err = storage.ConfirmFileWrite(markerPath); err != nil {
		return err
	}
	return nil
}
func createOnce(path string, data []byte) error {
	_, err := storage.CreateFile(path, data, 0600)
	if os.IsExist(err) {
		return storage.ConfirmFileWrite(path)
	}
	return err
}
