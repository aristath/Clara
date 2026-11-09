package helpers

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type ImageOutcomeUnknownError struct{ Message string }

func (e *ImageOutcomeUnknownError) Error() string        { return e.Message }
func (e *ImageOutcomeUnknownError) OutcomeUnknown() bool { return true }

// RenderImage executes the saved pipeline through its caller's existing process
// owner. The application job retains submission checkpoints and publication;
// the script retains its provider receipt in this same working directory.
func RenderImage(ctx context.Context, pipeline, settings *j.Object, options Options, timeout time.Duration) (*j.Object, error) {
	sources := object(pipeline.Get("sources"))
	render := text(pipeline.Get("render"))
	if sources == nil {
		return nil, errors.New("Frozen image pipeline sources are unavailable")
	}
	for _, name := range sources.Keys() {
		if filepath.Base(name) != name || name == "." || name == ".." {
			return nil, errors.New("Invalid pipeline filename")
		}
		if _, ok := sources.Get(name).(string); !ok {
			return nil, errors.New("Invalid frozen pipeline source: " + name)
		}
	}
	if !sources.Has(render) {
		return nil, errors.New("Frozen image pipeline script is missing")
	}
	if options.Spawn == nil {
		return nil, errors.New("Image pipeline requires its physical process owner")
	}
	directory, err := filepath.Abs(options.CWD)
	if err != nil {
		return nil, err
	}
	if err := storage.MkdirAll(directory, 0777); err != nil {
		return nil, err
	}
	for _, name := range sources.Keys() {
		if _, err := storage.ReplaceFile(filepath.Join(directory, j.UTF8(name)), []byte(j.UTF8(text(sources.Get(name)))), 0666); err != nil {
			return nil, err
		}
	}
	request := filepath.Join(directory, "request.json")
	if _, err := storage.ReplaceFile(request, j.Encode(settings), 0666); err != nil {
		return nil, err
	}
	script := filepath.Join(directory, j.UTF8(render))
	command, err := ScriptCommand(script)
	if err != nil {
		return nil, err
	}
	env := map[string]any{}
	for name, value := range options.Env {
		env[name] = value
	}
	env["IMAGE_REQUEST_FILE"] = request
	command.Cwd, command.Env, command.Timeout = directory, env, timeout
	output, err := options.Spawn(ctx, command)
	if err != nil {
		return nil, err
	}
	if output.ExitCode == nil || *output.ExitCode != 0 || output.BufferExceeded || output.Cancelled || output.TimedOut {
		value, _ := j.Decode(output.Stdout)
		failure := object(value)
		message, ok := failure.Get("error").(string)
		if !ok {
			message = j.UTF8(string(output.Stderr))
			if message == "" {
				message = "Image script interrupted; retained execution must be recovered before resubmission"
			}
		}
		if failure.Get("outcomeUnknown") == false {
			return nil, errors.New(message)
		}
		return nil, &ImageOutcomeUnknownError{Message: message}
	}
	value, err := j.Decode(output.Stdout)
	if err != nil {
		return nil, &ImageOutcomeUnknownError{Message: "Image script returned an unreadable receipt; repair the retained execution before retrying"}
	}
	result := object(value)
	path, mime := text(result.Get("path")), text(result.Get("mimeType"))
	if path == "" || !strings.HasPrefix(strings.ToLower(mime), "image/") {
		return nil, &ImageOutcomeUnknownError{Message: "Image script returned no image result; inspect the retained execution before retrying"}
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(directory, path)
	}
	return result.Copy().Merge(j.New("path", filepath.Clean(path), "mimeType", strings.ToLower(mime))), nil
}
