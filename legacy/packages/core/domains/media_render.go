package domains

import (
	"context"
	"crypto/sha256"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func (x *executionRuntime) generationProcess(ctx context.Context, job *j.Object, operation string, command process.Command) (process.Output, error) {
	request := process.Request{File: command.File, Args: command.Args, Cwd: command.Cwd, Env: command.Env, ReplaceEnv: command.ReplaceEnv, MaxBuffer: command.MaxBuffer, TimeoutMs: float64(command.Timeout) / float64(time.Millisecond), Binary: true, OwnDescendantSessions: command.OwnDescendantSessions}
	reply, err := x.waitProvider(ctx, job, operation, j.New("operation", "tool-effect", "job", job, "effect", j.New("kind", "playbook-process", "request", wireObject(request))))
	if err != nil {
		return process.Output{}, err
	}
	value, err := providerOutcome(reply)
	if err != nil {
		return process.Output{}, err
	}
	var output process.Result
	if err := decode(value, &output); err != nil {
		return process.Output{}, err
	}
	return process.Output{Stdout: output.StdoutBytes, Stderr: output.StderrBytes, ExitCode: output.ExitCode, TimedOut: output.TimedOut, Cancelled: output.Cancelled, Signal: output.Signal, BufferExceeded: output.BufferExceeded}, nil
}

func (h *Handler) mediaRuntime() (*j.Object, error) {
	return readMediaRuntime(h.appRoot)
}

func readMediaRuntime(appRoot string) (*j.Object, error) {
	data, err := storage.ReadRegularFile(filepath.Join(appRoot, "data/runtime.json"))
	if err != nil {
		return nil, conversations.JobStorageUnavailable("Generation runtime configuration needs repair: " + err.Error())
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, conversations.JobStorageUnavailable("Generation runtime configuration needs repair: " + err.Error())
	}
	configuration := objectValue(value)
	if configuration == nil {
		return nil, conversations.JobStorageUnavailable("Generation runtime configuration requires a JSON object")
	}
	return configuration, nil
}

// Existing generation records use Node's localeCompare order, including stable
// ties between canonically equivalent keys. UTF-16 canonical JSON is different.
func mediaFingerprint(value any) (string, error) {
	order, err := workspace.NewLocaleOrder()
	if err != nil {
		return "", err
	}
	defer order.Close()
	var canonical func(any) string
	canonical = func(value any) string {
		switch value := value.(type) {
		case *j.Object:
			keys := value.Keys()
			sort.SliceStable(keys, func(i, k int) bool { return order.CompareString(keys[i], keys[k]) < 0 })
			parts := make([]string, len(keys))
			for i, key := range keys {
				parts[i] = j.Quote(key) + ":" + canonical(value.Get(key))
			}
			return "{" + strings.Join(parts, ",") + "}"
		case []any:
			parts := make([]string, len(value))
			for i, entry := range value {
				parts[i] = canonical(entry)
			}
			return "[" + strings.Join(parts, ",") + "]"
		default:
			return string(j.Encode(value))
		}
	}
	encoded := canonical(value)
	if err := order.Err(); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(encoded))), nil
}
