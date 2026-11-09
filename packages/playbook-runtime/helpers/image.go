package helpers

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h helper) restore(folder string, sources *j.Object) error {
	if sources == nil {
		return errors.New("Invalid frozen pipeline sources")
	}
	if err := storage.MkdirAll(folder, 0777); err != nil {
		return err
	}
	for _, name := range sources.Keys() {
		if filepath.Base(name) != name || name == "." || name == ".." {
			return errors.New("Invalid frozen pipeline filename")
		}
		source, ok := sources.Get(name).(string)
		if !ok {
			return fmt.Errorf("Invalid frozen pipeline source: %s", name)
		}
		if _, err := storage.WriteContents(filepath.Join(folder, j.UTF8(name)), []byte(j.UTF8(source)), 0666); err != nil {
			return err
		}
	}
	return nil
}

// Custom scripts keep their actual process boundary. Native Krea preparation has
// no child or application owner; both forms return through the retained caller.
func (h helper) pipeline(ctx context.Context, entry, folder string, request *j.Object, snapshot bool) (any, error) {
	native := entry == "native:krea2"
	sources := object(object(request.Get("pipeline")).Get("sources"))
	if !native && !sources.Has(entry) {
		if snapshot {
			return nil, errors.New("Missing pipeline snapshot script")
		}
		return nil, errors.New("Missing pipeline preparation script")
	}
	// Native snapshots stay in memory. Composition restores frozen render files
	// once, for both native preparation and custom scripts.
	if !native || !snapshot {
		if err := h.restore(folder, sources); err != nil {
			return nil, err
		}
	}
	if native {
		return h.prepareKrea2(request, snapshot)
	}
	path := filepath.Join(folder, entry)
	interpreter := ""
	args := []string{path}
	switch {
	case strings.HasSuffix(entry, ".py"):
		interpreter = "python3"
	case strings.HasSuffix(entry, ".sh"):
		interpreter = "sh"
	default:
		var err error
		interpreter, err = os.Executable()
		if err != nil {
			return nil, err
		}
		args = []string{"--javascript-module", path}
	}
	env := map[string]any{}
	for key, value := range h.Env {
		env[key] = value
	}
	if snapshot {
		env["OPERATION"] = "snapshot"
		env["REQUEST_FILE"] = h.local("snapshot-input.json")
		if err := h.write("snapshot-input.json", request); err != nil {
			return nil, err
		}
	}
	if h.Spawn == nil {
		return nil, errors.New("Pipeline requires its physical process owner")
	}
	result, err := h.Spawn(ctx, process.Command{File: interpreter, Args: args, Cwd: h.CWD, Env: env, ReplaceEnv: true, OwnDescendantSessions: true, MaxBuffer: 8 * 1024 * 1024})
	if err != nil {
		return nil, err
	}
	if result.Cancelled {
		if err := context.Cause(ctx); err != nil {
			return nil, err
		}
		return nil, context.Canceled
	}
	if result.BufferExceeded {
		return nil, errors.New("Pipeline preparation output exceeded its buffer limit")
	}
	if result.ExitCode == nil || *result.ExitCode != 0 {
		message := string(result.Stderr)
		if message == "" {
			message = "Image preparation failed"
			if snapshot {
				message = "Pipeline snapshot failed"
			}
		}
		return nil, errors.New(message)
	}
	v, err := j.Decode(result.Stdout)
	if err != nil {
		return nil, err
	}
	if snapshot {
		if err := storage.Remove(h.local("snapshot-input.json")); err != nil {
			return nil, err
		}
		if err := storage.RemoveTree(folder); err != nil {
			return nil, err
		}
	}
	return v, nil
}

func (h helper) image(ctx context.Context) (any, error) {
	switch h.Env["OPERATION"] {
	case "prepare":
		var saved *j.Object
		if raw := h.Env["image_generation"]; raw != "" {
			v, err := parse(raw)
			if err != nil {
				return nil, err
			}
			saved = object(v)
		}
		recipe := object(saved.Get("recipe"))
		if recipe == nil {
			v, err := read(h.definition("recipe.json"))
			if err != nil {
				return nil, err
			}
			recipe = object(v)
		}
		operation := envDefault(h.Env, "operation", "generate")
		var v any
		var err error
		if source := object(object(saved.Get("pipeline")).Get("sources")).Get("tools.json"); source != nil {
			v, err = parse(text(source))
		} else {
			v, err = read(h.definition("tools.json"))
		}
		if err != nil {
			return nil, err
		}
		tools := object(v)
		model := envDefault(h.Env, "model", text(recipe.Get("default_model")))
		definition := object(object(recipe.Get("models")).Get(model))
		if definition == nil {
			return nil, fmt.Errorf("Unknown image model: %s", model)
		}
		id := text(definition.Get("pipeline"))
		pipeline := object(saved.Get("pipeline"))
		if pipeline == nil {
			pipeline = j.New("id", id).Merge(object(object(recipe.Get("pipelines")).Get(id)))
		}
		if !nonempty(pipeline.Get("prepare")) || !nonempty(pipeline.Get("render")) {
			return nil, fmt.Errorf("Image model %s has no pipeline scripts", model)
		}
		if pipeline.Get("sources") == nil {
			sources := j.New()
			for _, v := range unique(append([]any{"recipe.json", "tools.json"}, array(pipeline.Get("files"))...)) {
				name := text(v)
				if filepath.Base(name) != name {
					return nil, errors.New("Pipeline files must be in the playbook folder")
				}
				switch name {
				case "recipe.json":
					sources.Set(name, string(j.Encode(recipe)))
				case "tools.json":
					sources.Set(name, string(j.Encode(tools)))
				default:
					data, err := storage.ReadFile(h.definition(name))
					if err != nil {
						return nil, err
					}
					sources.Set(name, j.UTF8(string(data)))
				}
			}
			pipeline.Set("sources", sources)
		}
		v, err = parse(text(object(pipeline.Get("sources")).Get(text(pipeline.Get("config")))))
		if err != nil {
			return nil, err
		}
		config := object(v)
		if !contains(array(config.Get("operations")), operation) {
			return nil, fmt.Errorf("This pipeline does not support %s", operation)
		}
		tool := "generate_image"
		if operation == "edit" {
			tool = "edit_image"
		}
		parameters := object(object(tools.Get(tool)).Get("function"))
		parameters = object(parameters.Get("parameters"))
		schema := object(parameters.Get("properties")).Copy().Merge(object(object(config.Get("properties")).Get(operation)))
		args, err := inputArguments(schema, h.Env, false)
		if err != nil {
			return nil, err
		}
		for _, v := range array(parameters.Get("required")) {
			key := text(v)
			value := args.Get(key)
			if !args.Has(key) || (isString(value) && j.Trim(text(value)) == "") {
				return nil, fmt.Errorf("%s is required", key)
			}
		}
		if saved == nil && nonempty(pipeline.Get("snapshot")) {
			request := j.New("operation", operation, "args", args, "recipe", recipe, "pipeline", pipeline)
			v, err := h.pipeline(ctx, text(pipeline.Get("snapshot")), h.local("snapshot"), request, true)
			if err != nil {
				return nil, err
			}
			pipeline.Set("sources", v)
		}
		var previous any
		if saved != nil {
			previous = saved.Without("pipeline", "recipe")
		}
		return j.New("operation", operation, "args", args, "recipe", recipe, "pipeline", pipeline, "saved", previous, "recipe_sha256", digest(j.Encode(recipe))), nil
	case "compose":
		v, err := parse(h.Env["REQUEST"])
		if err != nil {
			return nil, err
		}
		request := object(v)
		if object(request.Get("args")) == nil || object(request.Get("pipeline")) == nil {
			return nil, errors.New("Image request requires prepared arguments and pipeline")
		}
		pipeline := object(request.Get("pipeline"))
		folder := h.local("pipeline")
		v, err = h.pipeline(ctx, text(pipeline.Get("prepare")), folder, request, false)
		if err != nil {
			return nil, err
		}
		settings := object(v)
		if settings == nil {
			return nil, errors.New("Image preparation must return a settings object")
		}
		inputs := settings.Without("parameters")
		if args := object(request.Get("args")); args.Has("nsfw") {
			inputs.Set("nsfw", args.Get("nsfw"))
		}
		sourceValue, err := parse(envDefault(h.Env, "IMAGE_SOURCE", "null"))
		if err != nil {
			return nil, err
		}
		source := object(sourceValue)
		saved := object(request.Get("saved"))
		sha := saved.Get("source_sha256")
		hasSHA := sha != nil
		if !hasSHA {
			sha = source.Get("sha256")
			hasSHA = source.Has("sha256")
		}
		effective := object(settings.Get("parameters")).Copy()
		if inputs.Has("nsfw") {
			effective.Set("nsfw", inputs.Get("nsfw"))
		}
		generation := j.New("pipeline", pipeline, "recipe", request.Get("recipe"), "settings", inputs, "parameters", effective)
		if hasSHA {
			generation.Set("source_sha256", sha)
		}
		result := inputs.Copy()
		if hasSHA {
			result.Set("source_sha256", sha)
		}
		result.Merge(j.New("pipeline", pipeline, "settings", inputs, "parameters", inputs.Copy().Merge(effective).Merge(j.New("image_generation", generation))))
		return result, nil
	}
	return nil, errors.New("Unknown image playbook operation")
}

func isString(v any) bool { _, ok := v.(string); return ok }
