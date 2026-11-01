package shortcodes

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	storage "github.com/aristath/go-storage"
)

// Installation keeps the existing one-time markers and raw bundled bytes. A
// retried installation confirms earlier publications without replacing edits.
func Install(directory, bundled, kind, durationUsage string) error {
	var marker string
	var names []string
	switch kind {
	case "sounds":
		marker, names = ".sfx-installed", []string{"sfx"}
	case "follow-up":
		marker, names = ".follow-up-installed", []string{"follow-up"}
	case "inner":
		marker, names = ".inner-voice-installed", []string{"inner-thought", "bring-forward", "terminate-session"}
	default:
		return fmt.Errorf("Unknown recipe installation %s", kind)
	}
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
	if kind != "sounds" {
		return nil
	}
	durationMarker := filepath.Join(directory, ".sfx-duration-installed")
	if exists, err := storage.Exists(durationMarker); err != nil {
		return err
	} else if exists {
		return storage.ConfirmFileWrite(durationMarker)
	}
	store := Store{Directory: directory}
	current, err := store.Read("sfx")
	if err != nil {
		// Deliberate deletion and an invalid operator recipe stay untouched. An
		// unavailable filesystem must remain recoverable rather than installed.
		var pathError *os.PathError
		if errors.As(err, &pathError) && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	recipe := object(current.Get("recipe"))
	props, args := object(recipe.Get("props")), object(recipe.Get("tool_call_args"))
	if recipe.Get("tool_call") == "play_sfx" && args.Get("sequence") == "$content" && !props.Has("duration") && !args.Has("duration") {
		source, err := (Store{Directory: bundled}).Read("sfx")
		if err != nil {
			return err
		}
		props.Set("duration", object(object(source.Get("recipe")).Get("props")).Get("duration"))
		args.Set("duration", "$props.duration")
		usage := recipe.Get("usage")
		if usage == nil {
			usage = recipe.Get("description")
		}
		recipe.Set("usage", text(usage)+"\n"+durationUsage)
		revision := text(current.Get("revision"))
		plan, err := store.Prepare("sfx", recipe, &revision, false)
		if err != nil {
			return err
		}
		if _, _, err = Publish(plan); err != nil {
			return err
		}
	}
	return createOnce(durationMarker, []byte("1\n"))
}
func createOnce(path string, data []byte) error {
	_, err := storage.CreateFile(path, data, 0600)
	if os.IsExist(err) {
		return storage.ConfirmFileWrite(path)
	}
	return err
}
