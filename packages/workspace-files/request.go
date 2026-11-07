package workspacefiles

import (
	"errors"
	"fmt"
	"syscall"
)

type Request struct {
	Domain     string         `json:"domain"`
	Op         string         `json:"op"`
	Root       string         `json:"root"`
	UserID     string         `json:"userId"`
	Path       string         `json:"path"`
	NextPath   string         `json:"nextPath"`
	MaxBytes   any            `json:"maxBytes"`
	Action     string         `json:"action"`
	Before     *mutationState `json:"before"`
	Recovering bool           `json:"recovering"`
	Invocation string         `json:"invocationId"`
	Content    string         `json:"content"`
	Mode       any            `json:"mode"`
	Limit      any            `json:"limit"`
	// The application owner rebinds authorization after decoding a retained write.
	Authorize func(string) error `json:"-"`
}

func Run(q Request) (any, error) {
	switch q.Op {
	case "clean-path":
		return CleanPath(q.Path)
	case "mime-type":
		return MimeType(q.Path), nil
	}
	if q.Root == "" || q.UserID == "" {
		return nil, errors.New("Workspace root and user are required")
	}
	w := Workspace{q.Root, q.UserID}
	switch q.Op {
	case "list":
		return w.List(q.Path)
	case "read":
		return w.Read(q.Path, q.MaxBytes)
	case "entry":
		target, err := w.resolve(q.Path, false, true)
		if err != nil {
			return nil, err
		}
		return entry(target.relative, target.absolute)
	case "mkdir":
		return w.Directory(q.Path)
	case "prepare-mutation":
		return w.prepareMutation(q)
	case "rename", "delete":
		return w.mutate(q)
	case "inspect":
		return w.Inspect(q.Path)
	case "prepare-write":
		return w.PrepareWrite(q.Path)
	default:
		return nil, fmt.Errorf("Unknown workspace operation %s", q.Op)
	}
}
func reply(value any, err error) map[string]any {
	result := map[string]any{"value": value}
	if err != nil {
		result = map[string]any{"error": err.Error()}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			result["errno"] = -int(errno)
		}
	}
	return result
}
