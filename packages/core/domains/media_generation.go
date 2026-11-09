package domains

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

const generationPrefix = "media-library:"

func libraryGeneration(job *j.Object, user string) bool {
	owner := objectValue(job.Get("owner"))
	return job != nil && owner.Get("userId") == user && !truthy(owner.Get("sessionId")) && strings.HasPrefix(stringValue(owner.Get("runId")), generationPrefix) && slices.Contains([]any{"generate_image", "edit_image", "generate_video"}, job.Get("name"))
}

func generationView(job *j.Object) *j.Object {
	args, result := objectValue(job.Get("args")), objectValue(job.Get("result"))
	kind := "image"
	if job.Get("name") == "generate_video" {
		kind = "video"
	}
	model, _ := args.Get("model").(string)
	prompt, _ := media.RequestedPrompt(media.Record{"tool": job.Get("name"), "parameters": plainMedia(args)}).(string)
	ids, seen := []any{}, map[string]bool{}
	for _, value := range values(result.Get("attachments")) {
		attachment := objectValue(value)
		if truthy(attachment.Get("speech")) {
			continue
		}
		id := attachment.Get("assetId")
		key := string(j.Encode(id))
		if !seen[key] {
			ids = append(ids, id)
			seen[key] = true
		}
	}
	var failure any
	if result.Get("ok") == false {
		failure = result.Get("text")
	}
	return j.New("id", job.Get("id"), "kind", kind, "model", model, "prompt", prompt, "status", job.Get("status"), "createdAt", job.Get("createdAt"), "updatedAt", job.Get("updatedAt"), "assetIds", ids, "error", failure)
}

func generationOutput(rows []media.VisibleRecord, field string, target any) (*j.Object, *j.Object) {
	outputs := []media.Record{}
	for _, visible := range rows {
		record := visible.Record
		provenance := objectValue(orderedMedia(record["provenance"]))
		tool, mime := stringValue(provenance.Get("tool")), stringValue(record["mimeType"])
		if visible.Shared || !strings.HasPrefix(stringValue(provenance.Get("invocation_id")), generationPrefix) || provenance.Get(field) != target {
			continue
		}
		if !(slices.Contains([]string{"generate_image", "edit_image"}, tool) && strings.HasPrefix(mime, "image/")) && !(tool == "generate_video" && strings.HasPrefix(mime, "video/")) {
			continue
		}
		outputs = append(outputs, record)
	}
	if len(outputs) == 0 {
		return nil, nil
	}
	record := outputs[0]
	p := objectValue(orderedMedia(record["provenance"]))
	parameters := objectValue(p.Get("parameters"))
	kind := "image"
	if strings.HasPrefix(stringValue(record["mimeType"]), "video/") {
		kind = "video"
	}
	model, ok := parameters.Get("model_id").(string)
	if !ok {
		model, _ = parameters.Get("model").(string)
	}
	prompt, _ := media.RequestedPrompt(plainMedia(p).(media.Record)).(string)
	ids := []any{}
	for _, record := range outputs {
		ids = append(ids, record["id"])
	}
	return j.New("id", j.String(p.Get("job_id")), "kind", kind, "model", model, "prompt", prompt, "status", "succeeded", "createdAt", orderedMedia(record["createdAt"]), "updatedAt", orderedMedia(record["createdAt"]), "assetIds", ids, "error", nil), p
}

func (h *Handler) generationOutput(ctx context.Context, user, field string, target any) (*j.Object, *j.Object, error) {
	value, err := h.mediaRun(ctx, user, "visible", nil)
	if err != nil {
		return nil, nil, conversations.JobStorageUnavailable(err.Error())
	}
	view, provenance := generationOutput(value.([]media.VisibleRecord), field, target)
	return view, provenance, nil
}

func (h *Handler) generationJob(ctx context.Context, user, id string) (*j.Object, error) {
	value, err := h.jobCall(user, "get", id)
	if err != nil {
		return nil, err
	}
	if job := objectValue(value); job != nil {
		if !libraryGeneration(job, user) {
			return nil, errors.New("Creation not found")
		}
		return generationView(job), nil
	}
	view, _, err := h.generationOutput(ctx, user, "job_id", id)
	if err != nil {
		return nil, err
	}
	if view == nil {
		return nil, errors.New("Creation is no longer pending")
	}
	return view, nil
}

func (h *Handler) generationJobs(ctx context.Context, user string) ([]any, error) {
	value, err := h.jobCall(user, "listMetadata", []any{"queued", "running", "pending"})
	if err != nil {
		return nil, err
	}
	rows := libraryGenerations(values(value), user)
	result := []any{}
	for _, row := range rows {
		view, err := h.generationJob(ctx, user, stringValue(objectValue(row).Get("id")))
		if err != nil {
			return nil, err
		}
		result = append(result, view)
	}
	return result, nil
}

func libraryGenerations(input []any, user string) []any {
	rows := []any{}
	for _, value := range input {
		if libraryGeneration(objectValue(value), user) {
			rows = append(rows, value)
		}
	}
	sort.SliceStable(rows, func(i, k int) bool {
		return contextNumber(objectValue(rows[i]).Get("createdAt")) > contextNumber(objectValue(rows[k]).Get("createdAt"))
	})
	return rows
}

func (x *executionRuntime) dispatchGeneration(ctx context.Context, user, name string, args *j.Object, requestID string) (*j.Object, error) {
	h := x.handler
	view, provenance, err := h.generationOutput(ctx, user, "invocation_id", generationPrefix+requestID+":create")
	if err != nil {
		return nil, err
	}
	if view != nil {
		hash, err := mediaFingerprint(args)
		if err != nil {
			return nil, err
		}
		if provenance.Get("request_sha256") != hash {
			return nil, errors.New("Request ID already used for different generation options")
		}
		return view, nil
	}
	loaded := h.setting(user, "load", nil)
	if loaded.Has("error") {
		return nil, conversations.JobStorageUnavailable(stringValue(loaded.Get("error")))
	}
	expanded := workspace.Expand(j.New("op", "expandSettings", "value", loaded.Get("result"), "root", h.root, "home", filepath.Dir(h.root), "workspace", filepath.Join(h.root, "users", user), "playbooks", filepath.Join(h.root, "playbooks")))
	if expanded.Has("error") {
		return nil, errors.New(stringValue(expanded.Get("error")))
	}
	policies, err := h.executionPolicies()
	if err != nil {
		return nil, err
	}
	profile, err := x.profile(user)
	if err != nil {
		return nil, err
	}
	if err := h.rememberObservations(x.host.ObservationContext()); err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	if h.executionProfiles != nil && !x.stopped.Load() {
		x.startSupervisor()
	}
	job, err := enqueueToolJob(profile, j.New("name", name, "args", args, "callId", "create", "owner", j.New("userId", user, "runId", generationPrefix+requestID, "workspace", objectValue(expanded.Get("result")).Get("workspace")), "resources", conversations.ExecutionResources(objectValue(policies.Get(name)), user), "dependencies", []any{}))
	if err != nil {
		return nil, err
	}
	return generationView(job), nil
}

func (x *executionRuntime) generationOperation(ctx context.Context, user string, input *j.Object) (any, error) {
	h := x.handler
	id := stringValue(input.Get("id"))
	switch input.Get("command") {
	case "media-create":
		prepared, err := h.prepareGeneration(ctx, user, input)
		if err != nil {
			return nil, err
		}
		return x.dispatchGeneration(ctx, user, stringValue(prepared.Get("name")), objectValue(prepared.Get("args")), stringValue(objectValue(input.Get("request")).Get("requestId")))
	case "media-regenerate":
		if !validGenerationRequestID(input.Get("requestId")) {
			return nil, errors.New("A valid request ID is required")
		}
		value, err := h.mediaRun(ctx, user, "visible", media.Record{"id": id})
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		rows := value.([]media.VisibleRecord)
		if len(rows) == 0 {
			return nil, errors.New("Regeneration is unavailable for this file")
		}
		record := objectValue(orderedMedia(rows[0].Record))
		provenance, _ := plainMedia(objectValue(record.Get("provenance"))).(media.Record)
		prepared, err := media.RegenerationInput(stringValue(record.Get("mimeType")), provenance)
		if err != nil {
			return nil, err
		}
		args := objectValue(orderedMedia(prepared["args"]))
		return x.dispatchGeneration(ctx, user, stringValue(prepared["name"]), args, stringValue(input.Get("requestId")))
	case "media-stop":
		view, err := h.generationJob(ctx, user, id)
		if err != nil {
			return nil, err
		}
		metadata, err := x.jobCall(user, "getMetadata", id)
		if err != nil {
			return nil, err
		}
		if metadata == nil {
			return view, nil
		}
		profile, err := x.profile(user)
		if err != nil {
			return nil, err
		}
		job, err := profile.Cancel(x.host.ObservationContext(), id)
		if err != nil {
			return nil, err
		}
		return generationView(job), nil
	}
	return nil, errors.New("Unknown media generation operation")
}
