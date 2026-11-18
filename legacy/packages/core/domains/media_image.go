package domains

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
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

func (x *executionRuntime) saveImageSubmission(job, checkpoint *j.Object) error {
	_, err := x.jobCall(jobUser(job), "saveCheckpoint", job.Get("id"), j.New("image-submission.json", checkpoint))
	return err
}
func (x *executionRuntime) imageSubmission(job *j.Object) (*j.Object, error) {
	raw, err := x.jobCall(jobUser(job), "readCheckpoint", job.Get("id"), "image-submission.json")
	if err != nil {
		return nil, err
	}
	checkpoint := objectValue(raw)
	if raw != nil && (checkpoint == nil || checkpoint.Get("request") == nil || checkpoint.Get("service") == nil) {
		return nil, conversations.JobStorageUnavailable("The retained image request needs repair before observation can continue")
	}
	return checkpoint, nil
}
func (x *executionRuntime) newImageSubmission(ctx context.Context, job *j.Object, provider *imageProvider) (*j.Object, error) {
	args := objectValue(job.Get("args"))
	prompt, err := x.handler.toolString(args, "prompt", true)
	if err != nil {
		return nil, err
	}
	id := stringValue(job.Get("id"))
	request := j.New("requestId", id, "prompt", prompt, "characterId", "none")
	if provider.characterID != "" {
		request.Set("characterId", provider.characterID)
	}
	for _, pair := range [][2]string{{"model", "modelId"}, {"orientation", "orientation"}, {"presets", "presets"}, {"adapters", "adapters"}} {
		if args.Has(pair[0]) && args.Get(pair[0]) != nil {
			request.Set(pair[1], args.Get(pair[0]))
		}
	}
	settings := j.New()
	for _, key := range []string{"width", "height", "steps", "guidance", "seed", "sampler", "scheduler", "negative_prompt", "reid_strength"} {
		if args.Has(key) {
			settings.Set(key, args.Get(key))
		}
	}
	if len(settings.Keys()) > 0 {
		request.Set("settings", settings)
	}
	checkpoint := j.New("service", provider.baseURL, "path", "/api/jobs", "request", request)
	if original := stringValue(args.Get("image_app_job")); original != "" {
		path, err := imageJobPath(original)
		if err != nil {
			return nil, err
		}
		checkpoint.Set("path", path+"/variation")
		checkpoint.Set("request", j.New("requestId", id))
	} else if args.Get("operation") == "edit" {
		input, err := x.handler.toolString(args, "input_path", true)
		if err != nil {
			return nil, err
		}
		source, err := x.imageEditingSource(ctx, jobUser(job), input)
		if err != nil {
			return nil, err
		}
		request.Set("references", []any{source.Get("sha256")})
		checkpoint.Set("source", source)
	}
	origin, err := x.generationOrigin(job, "generate_image", "edit_image")
	if err != nil {
		return nil, err
	}
	if origin == nil {
		origin = job
	}
	owner := objectValue(origin.Get("owner"))
	hash, err := mediaFingerprint(origin.Get("args"))
	if err != nil {
		return nil, err
	}
	renderHash, err := mediaFingerprint(job.Get("args"))
	if err != nil {
		return nil, err
	}
	tool := "generate_image"
	if args.Get("operation") == "edit" {
		tool = "edit_image"
	}
	checkpoint.Set("provenance", j.New("tool", tool, "render_job_id", id, "render_request_sha256", renderHash, "invocation_id", stringValue(owner.Get("runId"))+":"+stringValue(origin.Get("callId")), "request_sha256", hash, "job_id", origin.Get("id"), "session_id", owner.Get("sessionId")))
	if err := x.handler.rememberObservations(x.host.ObservationContext()); err != nil {
		return nil, err
	}
	return checkpoint, x.saveImageSubmission(job, checkpoint)
}

// An app-owned output becomes a reference inside the image app by hard link.
// Clara can use its authorized metadata without downloading or copying pixels.
func (x *executionRuntime) imageEditingSource(ctx context.Context, user, input string) (*j.Object, error) {
	if media.SafeName(input) {
		rows, err := x.handler.media.Visible(x.handler.mediaScope(user), input)
		if err != nil {
			return nil, err
		}
		if len(rows) > 0 {
			row := rows[0].Record
			reference := objectValue(orderedMedia(row["imageApp"]))
			if reference != nil {
				return j.New("path", input, "sha256", row["sha256"], "width", orderedMedia(row["width"]), "height", orderedMedia(row["height"]), "appJob", reference.Get("jobId")), nil
			}
		}
	}
	source, _, err := x.handler.imageSource(ctx, user, input)
	return source, err
}
func (x *executionRuntime) ensureImageReference(ctx context.Context, job, checkpoint *j.Object, provider *imageProvider) error {
	source := objectValue(checkpoint.Get("source"))
	if source == nil || checkpoint.Get("referenceSaved") == true {
		return nil
	}
	hash := stringValue(source.Get("sha256"))
	if source.Get("appJob") != nil {
		path, err := imageJobPath(stringValue(source.Get("appJob")))
		if err != nil {
			return err
		}
		reference, _, err := provider.json(ctx, http.MethodPost, path+"/reference", j.New())
		if err != nil {
			return err
		}
		if reference.Get("id") != hash || reference.Get("sha256") != hash {
			return errors.New("The app-owned editing source differs from its retained identity")
		}
		checkpoint.Set("referenceSaved", true)
		return x.saveImageSubmission(job, checkpoint)
	}
	asset, status, err := provider.json(ctx, http.MethodGet, "/api/catalog/assets/"+hash, nil)
	if err != nil && status != 404 {
		return err
	}
	if asset == nil || asset.Get("sha256") != hash {
		current, data, err := x.handler.imageSource(ctx, jobUser(job), stringValue(source.Get("path")))
		if err != nil {
			return err
		}
		if current.Get("sha256") != hash {
			return errors.New("The original editing source changed; restore its recorded bytes")
		}
		if err := provider.uploadReference(ctx, data, hash); err != nil {
			return err
		}
	}
	checkpoint.Set("referenceSaved", true)
	return x.saveImageSubmission(job, checkpoint)
}
func (p *imageProvider) uploadReference(ctx context.Context, data []byte, expected string) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	response, err := p.request(ctx, http.MethodPost, "/api/assets?name=reference.png", "application/octet-stream", bytes.NewReader(data), nil)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return err
	}
	value, err := j.Decode(raw)
	if err != nil || response.StatusCode < 200 || response.StatusCode >= 300 || objectValue(value).Get("id") != expected {
		return errors.New("The image application's reference upload is unconfirmed; the same source identity will be inspected on recovery")
	}
	return nil
}
func (x *executionRuntime) submitImage(ctx context.Context, job, checkpoint *j.Object, provider *imageProvider) (*j.Object, error) {
	if checkpoint.Get("service") != provider.baseURL {
		return nil, errors.New("This accepted image belongs to the previously configured image application; restore its client address before recovery")
	}
	id := stringValue(job.Get("id"))
	existing, err := provider.status(ctx, id)
	if err != nil {
		return nil, err
	}
	metadata, err := x.jobCall(jobUser(job), "getMetadata", id)
	if err != nil {
		return nil, err
	}
	if objectValue(metadata).Get("cancelRequested") == true || job.Get("cancelRequested") == true {
		path, _ := imageJobPath(id)
		cancelled, _, err := provider.json(ctx, http.MethodPost, path+"/cancel", j.New())
		return cancelled, err
	}
	if existing != nil {
		if checkpoint.Get("path") == "/api/jobs" && existing.Get("requestHash") != "" && !j.DeepEqual(existing.Get("request"), checkpoint.Get("request")) {
			return nil, errors.New("The image request ID refers to different inputs; it cannot publish another request's image")
		}
		return existing, nil
	}
	if err := x.ensureImageReference(ctx, job, checkpoint, provider); err != nil {
		return nil, err
	}
	checkpoint.Set("started", true)
	if err := x.saveImageSubmission(job, checkpoint); err != nil {
		return nil, err
	}
	// Reusing this frozen request ID is idempotent at the app's durable admission
	// boundary, including a lost response and cancellation before late admission.
	receipt, status, err := provider.json(ctx, http.MethodPost, stringValue(checkpoint.Get("path")), checkpoint.Get("request"))
	if err != nil && status == http.StatusBadRequest {
		return nil, fmt.Errorf("Image request rejected: %w", err)
	}
	if err == nil && receipt.Get("id") != id {
		return nil, errors.New("The image application returned another job's receipt")
	}
	return receipt, err
}
func imagePending(id string) *j.Object {
	return j.New("ok", true, "text", "Image request retained; waiting for the image application.", "data", j.New("image_job_id", id, "pending", true))
}
func (x *executionRuntime) renderImage(ctx context.Context, job *j.Object) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	tool := "generate_image"
	if objectValue(job.Get("args")).Get("operation") == "edit" {
		tool = "edit_image"
	}
	if err := x.authorizeGeneration(ctx, job, tool); err != nil {
		return nil, err
	}
	provider, err := x.handler.imageProvider()
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	checkpoint, err := x.imageSubmission(job)
	if err != nil {
		return nil, err
	}
	if checkpoint == nil {
		checkpoint, err = x.newImageSubmission(ctx, job, provider)
		if err != nil {
			return nil, err
		}
	}
	if receipt := objectValue(checkpoint.Get("receipt")); receipt != nil {
		return x.completeImage(ctx, job, checkpoint, receipt, provider)
	}
	receipt, err := x.submitImage(ctx, job, checkpoint, provider)
	if err != nil {
		// Keep the accepted local request on the existing pending observer when a
		// remote confirmation is uncertain. Only definite validation is final.
		if strings.HasPrefix(err.Error(), "Image request rejected:") {
			return nil, err
		}
		pending := imagePending(stringValue(job.Get("id")))
		objectValue(pending.Get("data")).Set("observationError", err.Error())
		return pending, nil
	}
	if receipt != nil && slices.Contains([]any{"succeeded", "failed", "rejected", "cancelled"}, receipt.Get("status")) {
		return x.completeImage(ctx, job, checkpoint, receipt, provider)
	}
	return imagePending(stringValue(job.Get("id"))), nil
}
func (x *executionRuntime) pollImage(ctx context.Context, job *j.Object) (*j.Object, error) {
	checkpoint, err := x.imageSubmission(job)
	if err != nil {
		return nil, err
	}
	if checkpoint == nil {
		return nil, conversations.JobStorageUnavailable("The accepted image request is unavailable; restore its retained checkpoint")
	}
	provider, err := x.handler.imageProvider()
	if err != nil && checkpoint.Get("receipt") == nil {
		return nil, &conversations.JobOutcomeUnknown{Err: err}
	}
	receipt := objectValue(checkpoint.Get("receipt"))
	if receipt == nil {
		receipt, err = x.submitImage(ctx, job, checkpoint, provider)
		if err != nil {
			if strings.HasPrefix(err.Error(), "Image request rejected:") {
				return j.New("ok", false, "text", err.Error()), nil
			}
			return nil, &conversations.JobOutcomeUnknown{Err: err}
		}
	}
	if receipt == nil {
		return nil, nil
	}
	if slices.Contains([]any{"queued", "running", "recovering", "unknown"}, receipt.Get("status")) {
		progress := imagePending(stringValue(job.Get("id")))
		if message := stringValue(receipt.Get("message")); message != "" {
			progress.Set("text", message)
		}
		objectValue(progress.Get("data")).Merge(j.New("status", receipt.Get("status"), "progress", receipt.Get("progress"), "observationError", receipt.Get("error")))
		if !j.DeepEqual(job.Get("result"), progress) {
			if _, err := x.jobCall(jobUser(job), "progress", job.Get("id"), progress); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}
	value, err := x.completeImage(ctx, job, checkpoint, receipt, provider)
	return objectValue(value), err
}
func (x *executionRuntime) completeImage(ctx context.Context, job, checkpoint, receipt *j.Object, provider *imageProvider) (any, error) {
	id := stringValue(job.Get("id"))
	if receipt.Get("status") != "succeeded" {
		if !slices.Contains([]any{"failed", "rejected", "cancelled"}, receipt.Get("status")) {
			return nil, &conversations.JobOutcomeUnknown{Err: errors.New("The image application returned an unknown outcome")}
		}
		message := stringValue(receipt.Get("error"))
		if message == "" {
			message = "Image request " + stringValue(receipt.Get("status"))
		}
		return j.New("ok", false, "text", message, "data", j.New("image_job_id", id, "cancelled", receipt.Get("status") == "cancelled")), nil
	}
	if provider != nil && checkpoint.Get("service") != provider.baseURL {
		return nil, conversations.JobStorageUnavailable("Restore the original image application address before publishing its retained output")
	}
	output := objectValue(receipt.Get("output"))
	resolved := objectValue(receipt.Get("resolved"))
	settings := objectValue(resolved.Get("settings"))
	if output.Get("sha256") == nil || contextNumber(output.Get("size")) <= 0 || settings.Get("width") == nil || settings.Get("height") == nil {
		return nil, &conversations.JobOutcomeUnknown{Err: errors.New("The image application has not published a complete output identity")}
	}
	link := fmt.Sprintf("%x", sha256.Sum256([]byte("clara:"+jobUser(job)+":"+id)))
	if checkpoint.Get("receipt") == nil {
		path, _ := imageJobPath(id)
		if _, _, err := provider.json(ctx, http.MethodPost, path+"/links", j.New("id", link, "name", "Clara attachment", "reference", jobUser(job)+":"+id)); err != nil {
			return nil, conversations.JobStorageUnavailable("Image output is ready; its retention link needs recovery: " + err.Error())
		}
		checkpoint.Set("receipt", receipt)
		if err := x.saveImageSubmission(job, checkpoint); err != nil {
			return nil, err
		}
	}
	provenance := objectValue(checkpoint.Get("provenance")).Copy()
	parameters := settings.Copy().Merge(j.New("model", resolved.Get("model"), "model_id", resolved.Get("modelId"), "prompt", resolved.Get("prompt"), "adapters", resolved.Get("adapters"), "references", resolved.Get("references"), "image_app_job", id))
	if objectValue(job.Get("args")).Has("input_path") {
		parameters.Set("input_path", objectValue(job.Get("args")).Get("input_path"))
	}
	styles := []any{}
	for _, raw := range values(resolved.Get("adapters")) {
		adapter := objectValue(raw)
		if adapter.Get("kind") == "style" && contextNumber(adapter.Get("strength")) > 0 {
			styles = append(styles, adapter.Copy())
		}
	}
	parameters.Set("styles", styles)
	provenance.Merge(j.New("prompt", resolved.Get("prompt"), "backend_job_id", id, "parameters", parameters))
	args := objectValue(job.Get("args"))
	filename := stringValue(args.Get("filename"))
	if filename == "" {
		filename = "generated-" + id + ".png"
	}
	record := media.Record{"id": id, "filename": filename, "mimeType": "image/png", "sizeBytes": output.Get("size"), "sha256": output.Get("sha256"), "width": settings.Get("width"), "height": settings.Get("height"), "createdAt": float64(time.Now().UnixMilli()), "description": "", "people": []any{}, "tags": []any{}, "source": "tool", "provenance": plainMedia(provenance), "imageApp": media.Record{"jobId": id, "linkId": link}}
	published, err := x.handler.mediaRun(ctx, jobUser(job), "register-image-reference", media.Record{"record": record})
	if err != nil {
		return nil, conversations.JobStorageUnavailable("Image is ready; its Clara attachment needs recovery: " + err.Error())
	}
	return x.finishImage(ctx, job, wireObject(media.AssetFromRecord(published.(media.Record), false)), id)
}
func (x *executionRuntime) cancelImages(ctx context.Context, job *j.Object) error {
	provider, err := x.handler.imageProvider()
	if err != nil {
		return err
	}
	checkpoint, err := x.imageSubmission(job)
	if err != nil {
		return err
	}
	if checkpoint != nil && checkpoint.Get("service") != provider.baseURL {
		return errors.New("Restore the accepted image application's address before cancelling this request")
	}
	path, err := imageJobPath(stringValue(job.Get("id")))
	if err != nil {
		return err
	}
	_, _, err = provider.json(ctx, http.MethodPost, path+"/cancel", j.New())
	return err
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
	alt := args.Get("alt")
	if !truthy(alt) {
		alt = asset.Get("filename")
	}
	text, err := h.llmString(key, map[string]any{"alt": alt, "url": asset.Get("url"), "asset_id": asset.Get("id"), "job_id": backend, "warnings": warning})
	if err != nil {
		return nil, err
	}
	return j.New("ok", true, "text", text, "attachments", []any{j.New("assetId", asset.Get("id"), "alt", alt)}, "data", j.New("asset_id", asset.Get("id"), "url", asset.Get("url"), "image_job_id", backend, "display", display)), nil
}

func (x *executionRuntime) generatedDisplay(ctx context.Context, job, asset *j.Object) (*j.Object, string, error) {
	h := x.handler
	plan, err := toolInvocationResult(h.prepareDisplay(ctx, jobUser(job), j.New("op", "prepare", "name", "display_set", "args", j.New("mode", "media", "asset_id", asset.Get("id")))))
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
