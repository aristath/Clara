package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Cancellation and publication can settle concurrently. Merge only their changed
// fields under the current owner; a stale snapshot must not erase accepted work.
// This lock covers canonical file calls only, never a provider or host callback.
func (x *executionRuntime) saveVideoSubmission(job, patch *j.Object) error {
	x.handler.videoSubmissionMu.Lock()
	defer x.handler.videoSubmissionMu.Unlock()
	id := job.Get("id")
	raw, err := x.jobCall(jobUser(job), "readCheckpoint", id, "video-submission.json")
	if err != nil {
		return err
	}
	current := objectValue(raw)
	if raw != nil && current == nil {
		return conversations.JobStorageUnavailable("Video submission checkpoint needs repair")
	}
	if changes := objectValue(patch.Get("cancellations")); changes != nil {
		previous := objectValue(current.Get("cancellations"))
		if current.Has("cancellations") && previous == nil {
			return conversations.JobStorageUnavailable("Video cancellation receipts need repair")
		}
		previous = previous.Copy()
		for _, id := range changes.Keys() {
			if changes.Get(id) == nil {
				previous.Del(id)
			} else {
				previous.Set(id, changes.Get(id))
			}
		}
		patch = patch.Copy().Merge(j.New("cancellations", previous))
	}
	next := current.Copy().Merge(patch)
	if next.Get("accepted") == true {
		next.Del("input")
	}
	_, err = x.jobCall(jobUser(job), "saveCheckpoint", id, j.New("video-submission.json", next))
	return err
}

func (h *Handler) videoReference(ctx context.Context, user, source, kind string) (*j.Object, error) {
	expanded := h.privateDomainCall(ctx, j.New("domain", "paths", "op", "expandPath", "user", user, "value", source))
	if expanded.Has("error") {
		_, err := toolInvocationResult(expanded)
		return nil, err
	}
	path, mime := stringValue(expanded.Get("result")), ""
	var sourceFile *os.File
	var closeSource func()
	if !filepath.IsAbs(path) {
		value, err := h.mediaRun(ctx, user, "asset-file", media.Record{"id": source})
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		asset := objectValue(orderedMedia(value))
		mime = stringValue(objectValue(asset.Get("asset")).Get("mimeType"))
		if !strings.HasPrefix(mime, kind+"/") {
			return nil, fmt.Errorf("Reference must be an owned %s asset", kind)
		}
		source, err := h.media.OpenSource(ctx, h.mediaScope(user), source)
		if err != nil {
			return nil, err
		}
		if source == nil {
			return nil, errors.New("Reference asset is unavailable")
		}
		sourceFile = source.File
		closeSource = func() { source.Close() }
	} else {
		var err error
		sourceFile, _, err = storage.OpenReadFile(path)
		if err != nil {
			return nil, err
		}
		closeSource = func() { sourceFile.Close() }
	}
	defer closeSource()
	file := sourceFile
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxVideoRequestBytes {
		return nil, errors.New("Reference must be a file within the backend transport limit")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxVideoRequestBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxVideoRequestBytes {
		return nil, errors.New("Reference must be a file within the backend transport limit")
	}
	if kind == "image" {
		mime = stringValue(media.Sniff(data))
		if !slices.Contains([]string{"image/png", "image/jpeg", "image/webp"}, mime) {
			return nil, errors.New("Reference must be PNG, JPEG or WebP")
		}
		dimensions := media.Dimensions(data, mime)
		if !truthy(dimensions["width"]) || !truthy(dimensions["height"]) {
			return nil, errors.New("Cannot read reference image dimensions")
		}
	} else {
		if mime == "" {
			mime = map[string]string{".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".wav": "audio/wav", ".mp3": "audio/mpeg", ".flac": "audio/flac", ".ogg": "audio/ogg", ".m4a": "audio/mp4"}[strings.ToLower(filepath.Ext(path))]
		}
		if !strings.HasPrefix(mime, kind+"/") {
			return nil, fmt.Errorf("Unsupported reference %s format", kind)
		}
	}
	return j.New("mime", mime, "base64", base64.StdEncoding.EncodeToString(data)), nil
}

func (x *executionRuntime) renderVideo(ctx context.Context, job *j.Object) (any, error) {
	if err := x.authorizeGeneration(ctx, job, "generate_video"); err != nil {
		return nil, err
	}
	provider, err := x.handler.videoProvider()
	if err != nil {
		return nil, err
	}
	id := stringValue(job.Get("id"))
	cancelled := func() (bool, error) {
		value, err := x.jobCall(jobUser(job), "getMetadata", id)
		return job.Get("cancelRequested") == true || objectValue(value).Get("cancelRequested") == true, err
	}
	cancelledResult := j.New("ok", false, "text", fmt.Sprintf("Video request %s cancelled before submission.", id), "data", j.New("cancelled", true, "video_job_id", id))
	raw, err := x.jobCall(jobUser(job), "readCheckpoint", id, "video-submission.json")
	if err != nil {
		return nil, err
	}
	submission := objectValue(raw)
	if raw != nil && submission == nil {
		return nil, &conversations.JobOutcomeUnknown{Err: errors.New("Video submission checkpoint is damaged; restore it before retrying")}
	}
	var existing *j.Object
	if submission != nil {
		existing, err = provider.status(ctx, id)
		if err != nil {
			if ctx.Err() != nil {
				return nil, err
			}
			return j.New("ok", true, "text", fmt.Sprintf("Video job %s is awaiting backend observation.", id), "data", j.New("video_job_id", id)), nil
		}
	}
	if existing != nil {
		if !submission.Has("accepted") {
			if err := x.saveVideoSubmission(job, j.New("accepted", true)); err != nil {
				return nil, err
			}
		}
	} else {
		if submission.Has("accepted") {
			return j.New("ok", false, "text", fmt.Sprintf("Accepted video job %s is missing; inspect it before generating again.", id), "data", j.New("outcomeUnknown", true, "video_job_id", id)), nil
		}
		if stopped, err := cancelled(); err != nil {
			return nil, err
		} else if stopped {
			return cancelledResult, nil
		}
		if submission == nil {
			input := objectValue(job.Get("args")).Without("parameters")
			input.Set("id", id)
			if _, err := x.handler.toolString(input, "prompt", true); err != nil {
				return nil, err
			}
			for _, key := range []string{"start_frame", "end_frame", "reference_images", "reference_videos", "reference_audios"} {
				if !input.Has(key) {
					continue
				}
				kind := "image"
				if key == "reference_videos" {
					kind = "video"
				} else if key == "reference_audios" {
					kind = "audio"
				}
				encode := func(value any) (*j.Object, error) {
					path, err := x.handler.toolString(j.New(key, value), key, true)
					if err != nil {
						return nil, err
					}
					return x.handler.videoReference(ctx, jobUser(job), path, kind)
				}
				if key == "start_frame" || key == "end_frame" {
					value, err := encode(input.Get(key))
					if err != nil {
						return nil, err
					}
					input.Set(key, value)
				} else if truthy(input.Get(key)) {
					paths, ok := input.Get(key).([]any)
					if !ok {
						return nil, fmt.Errorf("%s must contain reference paths", key)
					}
					encoded := []any{}
					for _, path := range paths {
						value, err := encode(path)
						if err != nil {
							return nil, err
						}
						encoded = append(encoded, value)
					}
					input.Set(key, encoded)
				}
			}
			if len(j.Encode(input)) > maxVideoRequestBytes {
				return nil, errors.New("Video request exceeds the backend's 512 MiB transport limit; use smaller reference files")
			}
			submission = j.New("input", input)
			if err := x.saveVideoSubmission(job, submission); err != nil {
				return nil, err
			}
		}
		input := objectValue(submission.Get("input"))
		if input == nil || input.Get("id") != id {
			return nil, &conversations.JobOutcomeUnknown{Err: errors.New("Video submission inputs are damaged; restore the frozen request before retrying")}
		}
		if err := provider.releaseGPU(ctx); err != nil {
			return nil, err
		}
		_, err = provider.submit(ctx, input, func() error {
			if stopped, err := cancelled(); err != nil {
				return err
			} else if stopped {
				return context.Canceled
			}
			return nil
		})
		if err == nil {
			if err := x.saveVideoSubmission(job, j.New("accepted", true)); err != nil {
				return nil, err
			}
		} else {
			if stopped, failure := cancelled(); failure != nil {
				return nil, failure
			} else if errors.Is(err, context.Canceled) && stopped {
				return cancelledResult, nil
			}
			var unknown *conversations.JobOutcomeUnknown
			if !errors.As(err, &unknown) {
				return nil, fmt.Errorf("Video request for model %s failed: %w", stringValue(input.Get("model")), err)
			}
		}
	}
	text, err := x.handler.llmString("tool_results.video.pending", map[string]any{"id": id})
	return j.New("ok", true, "text", text, "data", j.New("video_job_id", id)), err
}

func (x *executionRuntime) videoOrigin(job *j.Object) (*j.Object, error) {
	origin, err := x.generationOrigin(job, "generate_video")
	if err != nil {
		return nil, err
	}
	if origin == nil {
		origin = job
	}
	hash, err := mediaFingerprint(origin.Get("args"))
	if err != nil {
		return nil, err
	}
	args, owner := objectValue(job.Get("args")), objectValue(origin.Get("owner"))
	var prompt any
	if value, ok := args.Get("prompt").(string); ok {
		prompt = value
	}
	return j.New("tool", "generate_video", "invocation_id", stringValue(owner.Get("runId"))+":"+stringValue(origin.Get("callId")), "request_sha256", hash, "job_id", origin.Get("id"), "session_id", owner.Get("sessionId"), "prompt", prompt, "parameters", args.Get("parameters")), nil
}

func (x *executionRuntime) pollVideo(ctx context.Context, job *j.Object) (*j.Object, error) {
	for index, item := range values(job.Get("external")) {
		external := objectValue(item)
		if external.Get("kind") != "video" {
			continue
		}
		status := objectValue(objectValue(external.Get("metadata")).Get("receipt"))
		if status == nil {
			provider, err := x.handler.videoProvider()
			if err != nil {
				return nil, err
			}
			status, err = provider.status(ctx, stringValue(external.Get("id")))
			if err != nil {
				if ctx.Err() != nil {
					return nil, err
				}
				return nil, nil
			}
			if status == nil {
				value, err := x.renderVideo(ctx, job)
				if err != nil {
					return nil, err
				}
				if objectValue(value).Get("ok") == true {
					return nil, nil
				}
				return objectValue(value), nil
			}
			raw, err := x.jobCall(jobUser(job), "readCheckpoint", job.Get("id"), "video-submission.json")
			if err != nil {
				return nil, err
			}
			if objectValue(raw).Get("input") != nil {
				if err := x.saveVideoSubmission(job, j.New("accepted", true)); err != nil {
					return nil, err
				}
			}
			if status.Get("status") == "queued" || status.Get("status") == "running" {
				return nil, nil
			}
			externals := values(j.Clone(job.Get("external")))
			objectValue(externals[index]).Set("metadata", objectValue(external.Get("metadata")).Copy().Merge(j.New("receipt", status)))
			result := job.Get("result")
			if result == nil {
				result = j.New("ok", true, "text", "Video rendered; saving media.", "data", j.New("video_job_id", external.Get("id")))
			}
			if _, err := x.jobCall(jobUser(job), "pending", job.Get("id"), externals, result); err != nil {
				return nil, err
			}
		}
		origin, err := x.videoOrigin(job)
		if err != nil {
			return nil, err
		}
		return x.completeVideo(ctx, job, status, origin)
	}
	return nil, nil
}

// Stop callers and the poller share the canonical submission checkpoint. A
// confirmed or uncertain cancellation must not become another POST on replay.
func (x *executionRuntime) cancelVideos(ctx context.Context, job *j.Object) error {
	x.videoCancelMu.Lock()
	defer x.videoCancelMu.Unlock()
	provider, err := x.handler.videoProvider()
	if err != nil {
		return err
	}
	for _, item := range values(job.Get("external")) {
		external := objectValue(item)
		if external.Get("kind") != "video" {
			continue
		}
		id := stringValue(external.Get("id"))
		raw, err := x.jobCall(jobUser(job), "readCheckpoint", job.Get("id"), "video-submission.json")
		if err != nil {
			return err
		}
		submission := objectValue(raw)
		if raw != nil && submission == nil {
			return conversations.JobStorageUnavailable("Video cancellation checkpoint needs repair")
		}
		cancellations := objectValue(submission.Get("cancellations"))
		if submission.Has("cancellations") && cancellations == nil {
			return conversations.JobStorageUnavailable("Video cancellation receipts need repair")
		}
		state := cancellations.Get(id)
		if state == "confirmed" {
			continue
		}
		save := func(state any) error {
			return x.saveVideoSubmission(job, j.New("cancellations", j.New(id, state)))
		}
		if state != nil {
			status, err := provider.status(ctx, id)
			if err != nil {
				return err
			}
			if status != nil && slices.Contains([]any{"cancelled", "failed", "succeeded"}, status.Get("status")) {
				if err := save("confirmed"); err != nil {
					return err
				}
				continue
			}
			return &conversations.JobOutcomeUnknown{Err: errors.New("Video cancellation awaits its original backend outcome; it was not repeated")}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := save("started"); err != nil {
			return err
		}
		err = provider.cancel(ctx, id)
		var uncertain *conversations.JobOutcomeUnknown
		if errors.As(err, &uncertain) {
			return err
		}
		if err != nil {
			if saveErr := save(nil); saveErr != nil {
				return saveErr
			}
			return err
		}
		if err := save("confirmed"); err != nil {
			return err
		}
	}
	return nil
}

func videoProvenance(job, origin *j.Object) (*j.Object, error) {
	folder := filepath.Dir(stringValue(objectValue(job.Get("result")).Get("video_path")))
	optional := func(name string) (*string, error) {
		path := filepath.Join(folder, name)
		info, err := storage.Stat(path)
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() || info.Size() > 256*1024 {
			return nil, nil
		}
		data, err := storage.ReadFile(path)
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		text := string(data)
		return &text, nil
	}
	prompt, err := optional("prompt.txt")
	if err != nil {
		return nil, err
	}
	settings, err := optional("settings.json")
	if err != nil {
		return nil, err
	}
	provenance := origin.Copy()
	if provenance.Get("tool") == nil {
		provenance.Set("tool", "generate_video")
	}
	if prompt != nil {
		provenance.Set("prompt", strings.TrimSuffix(*prompt, "\n"))
	} else if !provenance.Has("prompt") {
		provenance.Set("prompt", nil)
	}
	if provenance.Get("parameters") == nil {
		provenance.Set("parameters", nil)
	}
	if settings != nil {
		if value, err := j.Decode([]byte(*settings)); err == nil && objectValue(value) != nil {
			provenance.Set("parameters", objectValue(provenance.Get("parameters")).Copy().Merge(objectValue(value)))
		}
	}
	return provenance.Merge(j.New("backend_job_id", job.Get("id"))), nil
}

func (x *executionRuntime) completeVideo(ctx context.Context, job, status, origin *j.Object) (*j.Object, error) {
	h, user := x.handler, jobUser(job)
	id := stringValue(status.Get("id"))
	if status.Get("status") == "queued" || status.Get("status") == "running" {
		return nil, nil
	}
	if status.Get("status") != "succeeded" {
		model := stringValue(status.Get("model"))
		if model == "" {
			model = stringValue(objectValue(job.Get("args")).Get("model"))
		}
		if model == "" {
			model = "not reported"
		}
		detail := status.Get("error")
		if detail == nil {
			detail = "No details"
		}
		text, err := h.llmString("tool_results.video.failed", map[string]any{"id": id, "model": model, "status": status.Get("status"), "error": detail})
		return j.New("ok", false, "text", text, "data", j.New("video_job_id", id, "model", model, "cancelled", status.Get("status") == "cancelled", "outcomeUnknown", status.Get("status") == "unknown")), err
	}
	result := objectValue(status.Get("result"))
	path, valid := result.Get("video_path").(string)
	if !valid || !filepath.IsAbs(path) || !strings.HasSuffix(path, "/video.mp4") {
		return nil, fmt.Errorf("Video job %s completed with invalid output metadata; do not generate a duplicate", id)
	}
	provenance, err := videoProvenance(status, origin)
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	visible, err := h.mediaRun(ctx, user, "visible", nil)
	if err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	raw, err := x.jobCall(jobUser(job), "readCheckpoint", job.Get("id"), "video-submission.json")
	if err != nil {
		return nil, err
	}
	submission := objectValue(raw)
	if submission == nil {
		if raw != nil {
			return nil, conversations.JobStorageUnavailable("Video publication checkpoint needs repair")
		}
		submission = j.New("accepted", true)
	}
	ids := objectValue(submission.Get("assets"))
	if submission.Has("assets") && ids == nil {
		return nil, conversations.JobStorageUnavailable("Video publication identities need repair")
	}
	if ids == nil {
		ids = j.New()
	}
	saved := map[string]*j.Object{}
	for _, item := range visible.([]media.VisibleRecord) {
		row := objectValue(orderedMedia(item.Record))
		if item.Shared || objectValue(row.Get("provenance")).Get("backend_job_id") != id {
			continue
		}
		if row.Get("mimeType") == "video/mp4" && saved["video"] == nil {
			saved["video"] = row
		} else if row.Get("mimeType") == "image/png" && saved["thumbnail"] == nil {
			saved["thumbnail"] = row
		}
	}
	for _, key := range []string{"video", "thumbnail"} {
		if row := saved[key]; row != nil {
			ids.Set(key, row.Get("id"))
		}
		if !ids.Has(key) {
			ids.Set(key, uuid())
		}
		if !media.SafeName(stringValue(ids.Get(key))) {
			return nil, conversations.JobStorageUnavailable("Video publication identities need repair")
		}
	}
	if ids.Get("video") == ids.Get("thumbnail") {
		return nil, conversations.JobStorageUnavailable("Video publication identities need repair")
	}
	if err := x.saveVideoSubmission(job, j.New("assets", ids, "accepted", true)); err != nil {
		return nil, err
	}
	assets := map[string]*j.Object{}
	for _, key := range []string{"video", "thumbnail"} {
		if row := saved[key]; row != nil {
			assets[key] = wireObject(media.AssetFromRecord(plainMedia(row).(media.Record), false))
			continue
		}
		path, filename, mime := path, "video.mp4", "video/mp4"
		if key == "thumbnail" {
			path, filename, mime = stringValue(result.Get("thumbnail_path")), "video-preview.png", "image/png"
		}
		file, _, err := storage.OpenReadFile(path)
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		record, failure := h.media.Publish(filepath.Join(h.root, "users", user, "assets"), file, media.Record{"id": ids.Get(key), "filename": filename, "mimeType": mime, "source": "tool", "provenance": plainMedia(provenance), "recover": true, "stream": true}, float64(time.Now().UnixMilli()))
		_ = file.Close()
		retained := h.rememberObservations(x.host.ObservationContext())
		if errors.Is(failure, media.ErrPublicationDeleted) || errors.Is(failure, media.ErrMetadataChanged) {
			return nil, failure
		}
		if failure != nil {
			return nil, conversations.JobStorageUnavailable(fmt.Sprintf("Video job %s is complete; media publication is pending local storage recovery. %v", id, failure))
		}
		if retained != nil {
			return nil, conversations.JobStorageUnavailable(retained.Error())
		}
		assets[key] = wireObject(media.AssetFromRecord(record, false))
	}
	asset, thumbnail := assets["video"], assets["thumbnail"]
	if _, err := h.mediaRun(ctx, user, "update", media.Record{"id": asset.Get("id"), "patch": media.Record{"ownedAssetIds": []any{thumbnail.Get("id")}}}); err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	if err := h.rememberObservations(x.host.ObservationContext()); err != nil {
		return nil, conversations.JobStorageUnavailable(err.Error())
	}
	display, warning, err := x.generatedDisplay(ctx, job, asset)
	if err != nil {
		return nil, err
	}
	text, err := h.llmString("tool_results.video.generated", map[string]any{"id": id, "url": asset.Get("url")})
	if err != nil {
		return nil, err
	}
	return j.New("ok", true, "text", text+warning, "attachments", []any{j.New("assetId", asset.Get("id"), "alt", "Generated video")}, "data", result.Copy().Merge(j.New("video_job_id", id, "asset_id", asset.Get("id"), "url", asset.Get("url"), "thumbnail_asset_id", thumbnail.Get("id"), "thumbnail_url", thumbnail.Get("url"), "display", display))), nil
}
