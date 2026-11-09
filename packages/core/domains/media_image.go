package domains

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	"github.com/aristath/go-playbook-runtime/helpers"
	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (x *executionRuntime) authorizeGeneration(ctx context.Context, job *j.Object, tool string) error {
	configured := x.handler.setting(jobUser(job), "load", nil)
	if configured.Has("error") {
		return conversations.JobStorageUnavailable(stringValue(configured.Get("error")))
	}
	owner := objectValue(job.Get("owner"))
	profile := stringValue(owner.Get("profile"))
	if profile == "" {
		profile = "chat"
	}
	e := &chatExposure{h: x.handler, ctx: ctx, user: jobUser(job), settings: objectValue(configured.Get("result")),
		scope: j.New("profile", profile, "sessionId", owner.Get("sessionId"), "settings", configured.Get("result")), toolContext: j.New("sessionId", owner.Get("sessionId"))}
	_, err := e.policy("authorize", j.New("name", tool))
	return err
}

// Origin lookup uses the existing single playbook store and retained physical
// receipt. Its acknowledgement travels with this actual media job's other calls.
func (x *executionRuntime) generationOrigin(job *j.Object, names ...string) (*j.Object, error) {
	owner := objectValue(job.Get("owner"))
	reply, err := x.waitProvider(x.host.ObservationContext(), job, "media-origin", j.New("operation", "tool-effect", "job", job,
		"effect", j.New("kind", "playbook-record", "operations", []any{playbookRecord("listPlaybookRunEvents", owner.Get("runId"))})))
	if err != nil {
		return nil, err
	}
	value, err := providerOutcome(reply)
	if err != nil {
		return nil, err
	}
	id := owner.Get("runId")
	rows := values(value)
	if len(rows) > 0 {
		for _, value := range values(rows[0]) {
			event := objectValue(value)
			if event.Get("eventType") == "tool_origin" {
				if candidate, ok := objectValue(event.Get("payload")).Get("jobId").(string); ok {
					id = candidate
				}
				break
			}
		}
	}
	value, err = x.jobCall(jobUser(job), "get", id)
	origin := objectValue(value)
	if err != nil || !slices.Contains(names, stringValue(origin.Get("name"))) {
		return nil, err
	}
	return origin, nil
}

func (x *executionRuntime) renderImage(ctx context.Context, job *j.Object) (any, error) {
	h, user := x.handler, jobUser(job)
	args, owner := objectValue(job.Get("args")), objectValue(job.Get("owner"))
	edit, tool := args.Get("operation") == "edit", "generate_image"
	if edit {
		tool = "edit_image"
	} else if args.Get("operation") != "generate" {
		return nil, errors.New("Unknown image operation")
	}
	if err := x.authorizeGeneration(ctx, job, tool); err != nil {
		return nil, err
	}
	prompt, err := h.toolString(args, "prompt", true)
	if err != nil {
		return nil, err
	}
	renderHash, err := mediaFingerprint(args)
	if err != nil {
		return nil, err
	}
	directory := filepath.Join(h.root, "users", user, "image-renders", stringValue(job.Get("id")))
	var identity *storage.DirectoryIdentity
	cleanup := func() {
		if _, err := storage.Stat(directory); os.IsNotExist(err) {
			return
		}
		if identity == nil || identity.Check() != nil {
			log.Printf("Image %s is saved; preserve unobserved or replaced execution files for repair", stringValue(job.Get("id")))
			return
		}
		if err := storage.RemoveTree(directory); err != nil {
			log.Printf("Image %s is saved; temporary cleanup needs repair: %v", stringValue(job.Get("id")), err)
		}
	}
	visible, err := h.mediaRun(ctx, user, "visible", nil)
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	for _, value := range visible.([]media.VisibleRecord) {
		provenance, _ := value.Record["provenance"].(media.Record)
		if value.Shared || provenance["render_job_id"] != job.Get("id") || provenance["render_request_sha256"] != renderHash {
			continue
		}
		// A malformed old checkpoint cannot discard an already published asset.
		if raw, failure := x.jobCall(jobUser(job), "readCheckpoint", job.Get("id"), "image-submission.json"); failure == nil {
			if data := objectValue(raw).Get("directory"); data != nil {
				var observed storage.DirectoryIdentity
				if decode(data, &observed) == nil && observed.Path == directory {
					identity = &observed
				}
			}
		}
		cleanup()
		backend := provenance["backend_job_id"]
		if backend == nil {
			backend = job.Get("id")
		}
		return x.finishImage(ctx, job, wireObject(media.AssetFromRecord(value.Record, false)), backend)
	}
	origin, err := x.generationOrigin(job, "generate_image", "edit_image")
	if err != nil {
		return nil, err
	}
	invocation := stringValue(owner.Get("runId")) + ":" + stringValue(job.Get("callId"))
	originalArgs, originalJob, session := args.Get("parameters"), job.Get("id"), owner.Get("sessionId")
	if origin != nil {
		invocation = stringValue(objectValue(origin.Get("owner")).Get("runId")) + ":" + stringValue(origin.Get("callId"))
		originalArgs, originalJob = origin.Get("args"), origin.Get("id")
		if value := objectValue(origin.Get("owner")).Get("sessionId"); value != nil {
			session = value
		}
	}
	requestHash, err := mediaFingerprint(originalArgs)
	if err != nil {
		return nil, err
	}
	raw, err := x.jobCall(jobUser(job), "readCheckpoint", job.Get("id"), "image-submission.json")
	if err != nil {
		return nil, err
	}
	checkpoint := objectValue(raw)
	unknown := func(message string) (any, error) {
		return j.New("ok", false, "text", message, "data", j.New("outcomeUnknown", true, "image_job_id", job.Get("id"))), nil
	}
	if raw != nil && checkpoint == nil {
		return unknown("Image execution checkpoint is damaged; repair the retained job before retrying")
	}
	started := false
	if checkpoint != nil {
		var valid bool
		started, valid = normalizeToolBoolean(checkpoint.Get("started")).(bool)
		if !valid {
			return unknown("Image execution checkpoint is damaged; repair the retained job before retrying")
		}
		if data := checkpoint.Get("directory"); data != nil {
			var observed storage.DirectoryIdentity
			if decode(data, &observed) != nil || observed.Path != directory {
				return unknown("Image execution directory observation needs repair")
			}
			identity = &observed
			if err := identity.Check(); err != nil {
				return nil, conversations.JobStorageUnavailable(err.Error())
			}
		}
		if started && checkpoint.Get("result") == nil {
			if _, err := storage.Stat(directory); err != nil {
				if os.IsNotExist(err) {
					return unknown("Image execution files are unavailable; restore the retained job before retrying")
				}
				return nil, err
			}
		}
	}
	result := objectValue(checkpoint.Get("result"))
	if checkpoint.Get("result") != nil && result == nil {
		return unknown("Image execution result is damaged; repair the retained job before retrying")
	}
	if result == nil {
		if !started {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if err := storage.MkdirAllDurable(directory, 0777, (*os.File).Sync); err != nil {
				return nil, err
			}
			identity, err = storage.SnapshotDirectory(directory)
			if err != nil {
				return nil, err
			}
		}
		settings := objectValue(args.Get("settings")).Copy()
		if truthy(args.Get("input_path")) && !started {
			input, err := h.toolString(args, "input_path", true)
			if err != nil {
				return nil, err
			}
			source, data, err := h.imageSource(ctx, user, input)
			if err != nil {
				return nil, err
			}
			if args.Has("source_sha256") && args.Get("source_sha256") != source.Get("sha256") {
				return nil, errors.New("The original source image has changed; restore its recorded bytes before regenerating")
			}
			extension := map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp"}[stringValue(media.Sniff(data))]
			path := filepath.Join(directory, "source"+extension)
			if _, err := storage.ReplaceFile(path, data, 0666); err != nil {
				return nil, err
			}
			settings.Set("input_path", path)
		} else if truthy(args.Get("input_path")) {
			previous := objectValue(checkpoint.Get("input"))
			if previous == nil {
				return nil, errors.New("Image execution inputs are damaged; restore the retained job before retrying")
			}
			settings.Merge(previous)
		}
		if !started {
			checkpoint = j.New("started", true, "input", settings, "directory", wireObject(identity))
			if _, err := x.jobCall(jobUser(job), "saveCheckpoint", job.Get("id"), j.New("image-submission.json", checkpoint)); err != nil {
				return nil, err
			}
		}
		config, err := h.mediaRuntime()
		if err != nil {
			return nil, err
		}
		timeout := time.Duration(contextNumber(objectValue(config.Get("media")).Get("imageTimeoutMs")) * float64(time.Millisecond))
		result, err = helpers.RenderImage(ctx, objectValue(args.Get("pipeline")), settings, helpers.Options{CWD: directory, Env: map[string]string{"CLARA_APP_ROOT": h.appRoot, "CLARA_USER_ID": user}, Spawn: func(ctx context.Context, command process.Command) (process.Output, error) {
			return x.generationProcess(ctx, job, "image-pipeline", command)
		}}, timeout)
		var uncertain interface{ OutcomeUnknown() bool }
		if errors.As(err, &uncertain) && uncertain.OutcomeUnknown() {
			return unknown(err.Error())
		}
		if err != nil {
			return nil, err
		}
		checkpoint.Set("result", result)
		if _, err := x.jobCall(jobUser(job), "saveCheckpoint", job.Get("id"), j.New("image-submission.json", checkpoint)); err != nil {
			return nil, err
		}
	}
	data, err := storage.ReadFile(stringValue(result.Get("path")))
	if err != nil {
		return nil, conversations.JobStorageUnavailable("Image output needs repair before import: " + err.Error())
	}
	mime := stringValue(media.Sniff(data))
	if mime == "" || mime != result.Get("mimeType") {
		return nil, errors.New("Image pipeline returned invalid image bytes")
	}
	dimensions := wireObject(media.Dimensions(data, mime))
	if !truthy(dimensions.Get("width")) || !truthy(dimensions.Get("height")) {
		return nil, errors.New("Image pipeline returned invalid image dimensions")
	}
	parameters := objectValue(args.Get("parameters")).Copy().Merge(dimensions).Merge(objectValue(result.Get("parameters")))
	if generation := objectValue(parameters.Get("image_generation")); generation != nil {
		parameters.Set("image_generation", generation.Copy().Merge(j.New("parameters", objectValue(generation.Get("parameters")).Copy().Merge(objectValue(result.Get("parameters"))))))
	}
	parameters.Merge(j.New("model_id", args.Get("model_id"), "pipeline_job_id", result.Get("job_id")))
	provenance := j.New("tool", tool, "render_job_id", job.Get("id"), "render_request_sha256", renderHash, "invocation_id", invocation, "request_sha256", requestHash, "prompt", prompt, "job_id", originalJob, "session_id", session, "parameters", parameters)
	options := media.Record{"id": job.Get("id"), "filename": args.Get("filename"), "mimeType": result.Get("mimeType"), "source": "tool", "provenance": plainMedia(provenance), "recover": true, "buffer": true}
	asset, err := h.media.Publish(filepath.Join(h.root, "users", user, "assets"), bytes.NewReader(data), options, float64(time.Now().UnixMilli()))
	if err != nil {
		return nil, conversations.JobStorageUnavailable(fmt.Sprintf("Image job %s completed; local publication needs repair: %v", stringValue(job.Get("id")), err))
	}
	if err := h.rememberObservations(x.host.ObservationContext()); err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	cleanup()
	return x.finishImage(ctx, job, wireObject(media.AssetFromRecord(asset, false)), job.Get("id"))
}

func (x *executionRuntime) finishImage(ctx context.Context, job, asset *j.Object, backend any) (any, error) {
	h := x.handler
	display, warning, err := x.generatedDisplay(ctx, job, asset)
	if err != nil {
		return nil, err
	}
	args := objectValue(job.Get("args"))
	key := "tool_results.image.generated"
	if args.Get("operation") == "edit" {
		key = "tool_results.image.edited"
	}
	text, err := h.llmString(key, map[string]any{"alt": args.Get("alt"), "url": asset.Get("url"), "asset_id": asset.Get("id"), "job_id": backend, "warnings": warning})
	if err != nil {
		return nil, err
	}
	return j.New("ok", true, "text", text, "attachments", []any{j.New("assetId", asset.Get("id"), "alt", args.Get("alt"))}, "data", j.New("asset_id", asset.Get("id"), "url", asset.Get("url"), "image_job_id", backend, "display", display)), nil
}

func (x *executionRuntime) generatedDisplay(ctx context.Context, job, asset *j.Object) (*j.Object, string, error) {
	h := x.handler
	plan, err := toolInvocationResult(h.displayApplication(ctx, jobUser(job), j.New("op", "prepare", "name", "display_set", "args", j.New("mode", "media", "asset_id", asset.Get("id")))))
	if err == nil {
		var reply *j.Object
		reply, err = x.waitProvider(ctx, job, "media-display", j.New("operation", "tool-effect", "job", job, "effect", plan))
		if err == nil {
			_, err = providerOutcome(reply)
		}
	}
	display, warning := j.New("ok", true), ""
	if errors.Is(err, conversations.ErrJobDetached) {
		return nil, "", err
	}
	if err != nil {
		display = j.New("ok", false, "error", err.Error())
		warning, err = h.llmString("tool_results.media.display_failed", map[string]any{"error": err.Error()})
		if err != nil {
			return nil, "", err
		}
	}
	return display, warning, nil
}
