package domains

import (
	"context"
	"fmt"
	"strings"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func (h *Handler) recognitionOptions(args *j.Object) (*j.Object, error) {
	language, err := h.toolString(args, "language", false)
	if err != nil {
		return nil, err
	}
	context, err := h.toolString(args, "context", false)
	if err != nil {
		return nil, err
	}
	tokens, err := h.toolNumber(args, "max_new_tokens")
	if err != nil {
		return nil, err
	}
	if tokens != nil && (!j.SafeInteger(tokens) || tokens.(float64) < 1) {
		return nil, fmt.Errorf("max_new_tokens must be a positive safe integer")
	}
	options := j.New()
	if language = j.Trim(language); language != "" && !strings.EqualFold(language, "auto") {
		options.Set("language", language)
	}
	if args.Get("context") != nil {
		options.Set("context", context)
	}
	if tokens != nil {
		options.Set("max_new_tokens", tokens)
	}
	return options, nil
}

func (h *Handler) beginAudioTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "audio-prepare")
	return h.audioToolStep(ctx, q)
}

func (h *Handler) audioToolEffect(ctx context.Context, q, effect *j.Object) *j.Object {
	if ctx.Err() != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, context.Cause(ctx)))
	}
	if err := h.configureAudioEffect(stringValue(objectValue(q.Get("toolInvocation")).Get("user")), effect); err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	q.Del("stage")
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) audioToolStep(ctx context.Context, q *j.Object) *j.Object {
	if err := h.observeMedia(q.Get("media")); err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	if q.Get("stage") == "audio-result" {
		return h.finishAudioTool(ctx, q)
	}
	name := stringValue(q.Get("op"))
	if q.Get("stage") == "audio-input-settings" {
		user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
		settings := h.setting(user, "load-device", nil)
		q.Set("observation", h.settings.Checkpoint())
		if settings.Get("error") != nil {
			return h.waitRequestTool(ctx, q, settings)
		}
		selected := objectValue(settings.Get("result")).Get("audioInputDevices")
		if selected == nil {
			selected = []any{}
		}
		q.Set("audioSelectedInputs", selected)
		return h.audioToolEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "recognition-status")))
	}
	if name == "speech_inputs" {
		return h.audioToolEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "inputs")))
	}
	args := objectValue(q.Get("args"))
	var path, id string
	var err error
	if name == "transcribe_audio" {
		path, err = h.toolString(args, "audio_path", false)
		if err == nil {
			id, err = h.toolString(args, "asset_id", false)
		}
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
	}
	options, err := h.recognitionOptions(args)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	if name == "listen_to_speech" {
		duration, err := h.toolNumber(args, "duration_seconds")
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		if duration == nil {
			duration = float64(5)
		}
		return h.audioToolEffect(ctx, q, j.New("kind", "audio-capture", "seconds", duration, "options", options))
	}
	if (j.Trim(path) == "") == (j.Trim(id) == "") {
		return h.retainToolReply(ctx, q, j.New("error", "Supply exactly one of audio_path or asset_id"))
	}
	if ctx.Err() != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, context.Cause(ctx)))
	}
	mime := ""
	if id != "" {
		value, err := h.assetCall(ctx, q, "asset-file", media.Record{"id": id, "observed": true})
		if err != nil {
			return h.assetToolFailure(ctx, q, err)
		}
		file := objectValue(orderedMedia(value))
		if file.Get("asset") == nil || stringValue(file.Get("path")) == "" {
			return h.retainToolReply(ctx, q, j.New("error", "Audio asset is unavailable"))
		}
		path, mime = stringValue(file.Get("path")), stringValue(objectValue(file.Get("asset")).Get("mimeType"))
	} else {
		user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
		value, err := workspace.Run(workspace.Request{Op: "inspect", Root: h.root, UserID: user, Path: path})
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		file := value.(workspace.File)
		path, mime = file.AbsolutePath, file.MimeType
	}
	if !strings.HasPrefix(mime, "audio/") {
		return h.retainToolReply(ctx, q, j.New("error", "Source must be an audio file"))
	}
	return h.audioToolEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "transcribe-file", "path", path, "options", options)))
}

func (h *Handler) audioEffectOutcome(ctx context.Context, q, outcome *j.Object) *j.Object {
	if outcome.Get("error") != nil {
		if q.Get("op") == "transcribe_audio" && ctx.Err() != nil {
			return h.retainToolReply(ctx, q, outcome.Copy().Merge(j.New("error", "Audio transcription cancelled", "code", "ABORT_ERR")))
		}
		return h.retainToolReply(ctx, q, outcome.Copy())
	}
	q.Del("effect")
	q.Merge(j.New("stage", "audio-result", "audioRaw", outcome.Get("result")))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) finishAudioTool(ctx context.Context, q *j.Object) *j.Object {
	raw := objectValue(q.Get("audioRaw"))
	if q.Get("op") == "speech_inputs" {
		if !q.Has("audioSelectedInputs") {
			q.Merge(j.New("stage", "audio-input-settings", "audioInputs", raw))
			q.Del("audioRaw")
			return h.retainToolReply(ctx, q, j.New("next", q))
		}
		data := objectValue(q.Get("audioInputs")).Copy().Merge(j.New("selected_inputs", q.Get("audioSelectedInputs"), "recognition", raw))
		return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", "Clara's microphones and speech recognition capabilities.", "data", data)))
	}
	if q.Get("op") == "listen_to_speech" {
		if !truthy(raw.Get("transcript")) {
			message := raw.Get("error")
			if message == nil {
				message = "Transcription failed"
			}
			return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", "Transcription failed: "+j.String(message)+". The recording is saved for retry. Do not record again automatically; use transcribe_audio with this asset_id to retry.", "data", j.New("asset_id", objectValue(raw.Get("asset")).Get("id"), "transcriptionStatus", "error"))))
		}
		raw = objectValue(raw.Get("transcript")).Copy().Merge(j.New("microphone", raw.Get("microphone"), "asset_id", objectValue(raw.Get("asset")).Get("id")))
	}
	text := raw.Get("transcript")
	if !truthy(text) {
		text = "No speech detected."
	}
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", text, "data", raw)))
}
