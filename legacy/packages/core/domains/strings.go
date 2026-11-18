package domains

import (
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"sync"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type missingLlmString struct{ key, path string }

func (e *missingLlmString) Error() string {
	return fmt.Sprintf("Missing LLM string %q in %s", e.key, e.path)
}

func (h *Handler) maybeLlmString(key string, vars map[string]any) (string, bool, error) {
	value, err := h.llmString(key, vars)
	var missing *missingLlmString
	if errors.As(err, &missing) {
		return "", false, nil
	}
	return value, err == nil, err
}

type llmStrings struct {
	sync.Mutex
	mtime  float64
	values *j.Object
}

var stringVariable = regexp.MustCompile(`\{\{([a-zA-Z0-9_.-]+)\}\}`)

func (h *Handler) llmString(key string, vars map[string]any) (string, error) {
	path := filepath.Join(h.appRoot, "data/llm-strings.json")
	h.strings.Lock()
	defer h.strings.Unlock()
	info, err := storage.Stat(path)
	if err != nil {
		return "", err
	}
	mtime := float64(info.ModTime().Unix())*1000 + float64(info.ModTime().Nanosecond())/1e6
	if h.strings.values == nil || h.strings.mtime != mtime {
		data, err := storage.ReadFile(path)
		if err != nil {
			return "", err
		}
		value, err := j.Decode(data)
		if err != nil {
			return "", err
		}
		object, ok := value.(*j.Object)
		if !ok {
			return "", fmt.Errorf("Invalid LLM strings file: %s", path)
		}
		values, ok := object.Get("strings").(*j.Object)
		if !ok {
			return "", fmt.Errorf("Invalid LLM strings file: %s", path)
		}
		for _, name := range values.Keys() {
			if _, ok := values.Get(name).(string); !ok {
				return "", fmt.Errorf("LLM string %q must be a string", name)
			}
		}
		h.strings.values, h.strings.mtime = values, mtime
	}
	template, ok := h.strings.values.Get(key).(string)
	if !ok {
		return "", &missingLlmString{key, path}
	}
	rendered := stringVariable.ReplaceAllStringFunc(template, func(match string) string {
		name := stringVariable.FindStringSubmatch(match)[1]
		value, found := vars[name]
		if !found && err == nil {
			err = fmt.Errorf("Missing variable %q for LLM string %q", name, key)
		}
		if value == nil {
			return ""
		}
		return j.String(value)
	})
	return rendered, err
}
