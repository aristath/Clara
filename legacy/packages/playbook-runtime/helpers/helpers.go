// Package helpers owns the bundled generation and identity preparation operations.
// It opens no application stores; the existing playbook host retains execution,
// cancellation, checkpoints and returned process results.
package helpers

import (
	"context"
	"crypto/sha256"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type Options struct {
	DefinitionDir, CWD string
	Env                map[string]string
	Spawn              func(context.Context, process.Command) (process.Output, error)
}

// ScriptCommand shares the supported Python, shell and Go-hosted JavaScript
// entry points across preparation, rendering and readiness checks.
func ScriptCommand(path string) (process.Command, error) {
	command := process.Command{File: "python3", Args: []string{path}, OwnDescendantSessions: true}
	if strings.HasSuffix(path, ".sh") {
		command.File = "sh"
	} else if !strings.HasSuffix(path, ".py") {
		file, err := os.Executable()
		if err != nil {
			return process.Command{}, err
		}
		command.File, command.Args = file, []string{"--javascript-module", path}
	}
	return command, nil
}

func Known(name string) bool {
	switch name {
	case "image", "video", "references", "identity":
		return true
	}
	return false
}

func Run(ctx context.Context, name string, options Options) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	h := helper{Options: options}
	var value any
	var err error
	switch name {
	case "image":
		value, err = h.image(ctx)
	case "video":
		value, err = h.video()
	case "references":
		value, err = h.references()
	case "identity":
		value, err = h.identity()
	default:
		return "", fmt.Errorf("Unknown native playbook helper: %s", name)
	}
	if err != nil {
		return "", err
	}
	text := string(j.Encode(value))
	if name == "identity" {
		text += "\n"
	}
	return text, nil
}

type helper struct{ Options }

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func array(v any) []any      { a, _ := v.([]any); return a }
func text(v any) string      { s, _ := v.(string); return s }
func number(v any) float64 {
	n, ok := v.(float64)
	if !ok {
		return math.NaN()
	}
	return n
}
func nonempty(v any) bool { s, ok := v.(string); return ok && j.Trim(s) != "" }
func fallback(v, other any) any {
	if v == nil {
		return other
	}
	return v
}
func digest(data []byte) string   { return fmt.Sprintf("%x", sha256.Sum256(data)) }
func parse(s string) (any, error) { return j.Decode([]byte(s)) }
func read(path string) (any, error) {
	data, err := storage.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return j.Decode(data)
}
func (h helper) local(name string) string      { return filepath.Join(h.CWD, name) }
func (h helper) definition(name string) string { return filepath.Join(h.DefinitionDir, name) }
func (h helper) write(name string, value any) error {
	_, err := storage.WriteContents(h.local(name), j.Encode(value), 0666)
	return err
}
func (h helper) output(name string, value any) (any, error) { return value, h.write(name, value) }
func contains(a []any, value any) bool {
	for _, item := range a {
		if j.DeepEqual(item, value) {
			return true
		}
	}
	return false
}
func unique(a []any) []any {
	out := []any{}
	for _, item := range a {
		if !contains(out, item) {
			out = append(out, item)
		}
	}
	return out
}

func envNumber(raw string) float64 {
	if n, ok := j.IntegerString(raw).(float64); ok {
		return n
	}
	n, err := strconv.ParseFloat(j.Trim(raw), 64)
	if err != nil {
		return math.NaN()
	}
	return n
}

func numeric(value any, field string, minimum, maximum float64, integer bool) (float64, error) {
	if s, ok := value.(string); ok && j.Trim(s) != "" {
		value = envNumber(s)
	}
	n := number(value)
	if math.IsNaN(n) || math.IsInf(n, 0) || n < minimum || n > maximum || (integer && !j.SafeInteger(n)) {
		kind := "a number"
		if integer {
			kind = "an integer"
		}
		return 0, fmt.Errorf("%s must be %s from %s to %s", field, kind, numericLabel(minimum), numericLabel(maximum))
	}
	return n, nil
}

func inputArguments(schema *j.Object, env map[string]string, video bool) (*j.Object, error) {
	args := j.New()
	for _, key := range schema.Keys() {
		raw, exists := env[key]
		if !exists {
			continue
		}
		var value any = raw
		var err error
		switch object(schema.Get(key)).Get("type") {
		case "object", "array":
			value, err = parse(raw)
		case "boolean":
			switch strings.ToLower(j.Trim(raw)) {
			case "true", "yes", "1":
				value = true
			case "false", "no", "0":
				value = false
			case "on":
				if video {
					value = true
				} else {
					err = fmt.Errorf("%s must be true or false", key)
				}
			case "off":
				if video {
					value = false
				} else {
					err = fmt.Errorf("%s must be true or false", key)
				}
			default:
				err = fmt.Errorf("%s must be true or false", key)
			}
			if video && err != nil {
				err = fmt.Errorf("Invalid %s", key)
			}
		case "integer", "number":
			if video && j.Trim(raw) == "" {
				return nil, fmt.Errorf("Invalid %s", key)
			}
			value = envNumber(raw)
		}
		if err != nil {
			return nil, err
		}
		args.Set(key, value)
	}
	return args, nil
}

func validateImages(value any, count int, label string) error {
	images, ok := value.([]any)
	if !ok || (count >= 0 && len(images) != count) || (count < 0 && len(images) > 1) {
		return fmt.Errorf("Invalid %s reference images", label)
	}
	ids := []any{}
	for _, image := range images {
		id := object(image).Get("id")
		if !nonempty(id) || contains(ids, id) {
			return fmt.Errorf("Invalid %s reference images", label)
		}
		ids = append(ids, id)
	}
	return nil
}

func numericLabel(value float64) string {
	if math.IsNaN(value) {
		return "NaN"
	}
	if math.IsInf(value, 1) {
		return "Infinity"
	}
	return j.String(value)
}

func (h helper) numberEnv(key string) float64 {
	if raw, ok := h.Env[key]; ok {
		return envNumber(raw)
	}
	return math.NaN()
}

// flatMap keeps a scalar callback result as one entry, matching editable catalogs.
func flatValues(value any) []any {
	if value == nil {
		return nil
	}
	if a, ok := value.([]any); ok {
		return a
	}
	return []any{value}
}

func schemaNumber(value any) float64 {
	if value == nil {
		return 0
	}
	if b, ok := value.(bool); ok {
		if b {
			return 1
		}
		return 0
	}
	return envNumber(j.String(value))
}

func envDefault(env map[string]string, key, value string) string {
	if v, ok := env[key]; ok {
		return v
	}
	return value
}
func isString(value any) bool { _, ok := value.(string); return ok }
