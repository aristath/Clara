package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) beginSpeechTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "speech-start")
	return h.speechToolStep(ctx, q)
}

func (h *Handler) speechEffect(ctx context.Context, q, effect *j.Object, after string) *j.Object {
	if ctx.Err() != nil {
		return h.speechFailure(ctx, q, fileReply(nil, context.Cause(ctx)))
	}
	q.Del("stage")
	q.Set("speechNext", after)
	q.Set("effect", effect)
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) speechFault(ctx context.Context, q *j.Object, err error) *j.Object {
	var syntax speechJSONError
	if errors.As(err, &syntax) {
		return h.speechEffect(ctx, q, j.New("kind", "json-error", "text", syntax.text), "speech-json-error")
	}
	var published *media.PublishedError
	if errors.Is(err, media.ErrRecordUnavailable) || errors.As(err, &published) {
		return h.assetToolFailure(ctx, q, err)
	}
	if q.Get("stage") == "speech-publish" && !errors.Is(err, media.ErrPublicationDeleted) {
		return h.assetToolFailure(ctx, q, err)
	}
	return h.speechFailure(ctx, q, fileReply(nil, err))
}

func (h *Handler) speechFailure(ctx context.Context, q, failure *j.Object) *j.Object {
	clips := values(q.Get("speechClips"))
	if len(clips) == 0 {
		return h.retainToolReply(ctx, q, failure)
	}
	result := speechBatchResult(clips, true)
	result.Set("text", stringValue(result.Get("text"))+fmt.Sprintf("\nBatch stopped after %d completed clips: %s. Completed clips are already attached; do not regenerate the whole batch.", len(values(result.Get("attachments"))), j.String(failure.Get("error"))))
	return h.retainToolReply(ctx, q, failure.Without("error").Merge(j.New("result", result)))
}

func speechBatchResult(clips []any, ok bool) *j.Object {
	attachments, messages := []any{}, []string{}
	for _, value := range clips {
		clip := objectValue(value)
		messages = append(messages, stringValue(clip.Get("text")))
		attachments = append(attachments, values(clip.Get("attachments"))...)
	}
	return j.New("ok", ok, "text", strings.Join(messages, "\n"), "attachments", attachments)
}

func (h *Handler) speechEffectOutcome(ctx context.Context, q, effect, outcome *j.Object) *j.Object {
	if outcome.Get("error") != nil {
		if (effect.Get("kind") == "speech-playback" || effect.Get("kind") == "display-speech") && ctx.Err() == nil {
			q.Set("speechPlaybackError", outcome.Get("error"))
		} else {
			return h.speechFailure(ctx, q, outcome.Copy())
		}
	}
	q.Del("effect")
	q.Set("stage", q.Get("speechNext"))
	q.Del("speechNext")
	q.Set("speechRaw", outcome.Get("result"))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) speechToolStep(ctx context.Context, q *j.Object) *j.Object {
	if err := h.observeMedia(q.Get("media")); err != nil {
		return h.waitRequestTool(ctx, q, fileReply(nil, err))
	}
	args := objectValue(q.Get("args"))
	name := stringValue(q.Get("op"))
	plan := objectValue(q.Get("speechPlan"))
	input := objectValue(plan.Get("input"))
	switch q.Get("stage") {
	case "speech-start":
		if name == "speech_voices" {
			doc, err := readToolText(filepath.Join(h.appRoot, "docs/qwen-tts.md"), nil)
			if err != nil {
				return h.speechFault(ctx, q, err)
			}
			q.Set("speechDoc", doc)
			return h.speechEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "speech-voices")), "speech-voices")
		}
		if ctx.Err() != nil {
			return h.speechFailure(ctx, q, fileReply(nil, context.Cause(ctx)))
		}
		if name == "create_speech_clone_prompt" {
			reference, err := h.speechReference(args)
			if err != nil {
				return h.speechFault(ctx, q, err)
			}
			q.Set("speechPlan", j.New("input", reference))
			return h.speechReferenceReady(ctx, q, reference)
		}
		properties, err := h.speechProperties()
		if err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		entries, batch, err := h.speechEntries(args, properties)
		if err != nil {
			return h.speechFault(ctx, q, err)
		}
		q.Merge(j.New("speechEntries", entries, "speechBatch", batch, "speechClips", []any{}, "stage", "speech-entry"))
	case "speech-entry":
		if ctx.Err() != nil {
			return h.speechFailure(ctx, q, fileReply(nil, context.Cause(ctx)))
		}
		properties, err := h.speechProperties()
		if err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		entry := objectValue(values(q.Get("speechEntries"))[len(values(q.Get("speechClips")))])
		prepared, err := h.prepareSpeechPlan(ctx, q, entry, properties)
		if err != nil {
			return h.speechFault(ctx, q, err)
		}
		q.Merge(j.New("speechEntry", entry, "speechPlan", prepared))
		return h.speechReferenceReady(ctx, q, objectValue(prepared.Get("input")))
	case "speech-reference":
		input.Del("reference_recipe")
		input.Set("reference_audio", q.Get("speechRaw"))
		return h.speechReferenceReady(ctx, q, input)
	case "speech-filename":
		filename, err := h.toolStringOr(objectValue(q.Get("speechEntry")), "filename", "clara-speech.json")
		if err != nil {
			return h.speechFault(ctx, q, err)
		}
		if plan.Get("embedded") != true && (!strings.HasSuffix(strings.ToLower(filename), ".json") || strings.ContainsAny(filename, "/\\")) {
			return h.speechFault(ctx, q, errors.New("filename must be a JSON filename without a path"))
		}
		plan.Set("filename", filename)
		q.Set("stage", "speech-settings")
	case "speech-settings":
		user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
		settings := h.setting(user, "load-device", nil)
		q.Set("observation", h.settings.Checkpoint())
		if settings.Get("error") != nil {
			return h.waitRequestTool(ctx, q, settings)
		}
		plan.Set("autoPlay", objectValue(settings.Get("result")).Get("audioAutoPlay") != false)
		if truthy(input.Get("reference_audio")) {
			reference := j.New()
			for _, field := range []string{"reference_audio", "reference_text", "x_vector_only_mode"} {
				if input.Has(field) {
					reference.Set(field, input.Get(field))
				}
			}
			return h.speechEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "clone-prompt", "input", reference)), "speech-clone-input")
		}
		return h.speechEffect(ctx, q, j.New("kind", "speech-prepare", "input", input), "speech-prepared")
	case "speech-clone-input":
		value, err := parseSpeechJSON(j.DecodeBase64(stringValue(q.Get("speechRaw"))))
		if err != nil {
			return h.speechFault(ctx, q, err)
		}
		input.Set("voice_clone_prompt", value)
		for _, field := range []string{"reference_audio", "reference_text", "x_vector_only_mode"} {
			input.Del(field)
		}
		return h.speechEffect(ctx, q, j.New("kind", "speech-prepare", "input", input), "speech-prepared")
	case "speech-prepared":
		speech := j.New("text", plan.Get("text")).Merge(toolSpeechSettings(objectValue(q.Get("speechRaw"))))
		plan.Set("speech", speech)
		if plan.Get("embedded") == true {
			plan.Set("id", uuid())
			q.Set("stage", "speech-ready")
		} else {
			if _, err := media.Filename(plan.Get("filename")); err != nil {
				return h.speechFault(ctx, q, err)
			}
			q.Merge(j.New("stage", "speech-publish", "speechPublication", h.speechPublication(q, j.Encode(speech), stringValue(plan.Get("filename")), speechRecipeMIME)))
		}
	case "speech-clone-output":
		data := j.DecodeBase64(stringValue(q.Get("speechRaw")))
		q.Merge(j.New("stage", "speech-publish", "speechPublication", h.speechPublication(q, data, "clara-clone-prompt.json", speechCloneMIME)))
	case "speech-publish":
		publication := objectValue(q.Get("speechPublication"))
		options := objectValue(publication.Get("options"))
		directory := stringValue(publication.Get("directory"))
		value, err := h.assetCall(context.WithoutCancel(ctx), q, "publication-record", media.Record{"directory": directory, "id": options.Get("id")})
		if err != nil {
			return h.speechFault(ctx, q, err)
		}
		row, _ := value.(media.Record)
		if row == nil {
			data, err := base64.StdEncoding.DecodeString(stringValue(publication.Get("data")))
			if err != nil {
				return h.speechFault(ctx, q, err)
			}
			opts, _ := plainMedia(options).(media.Record)
			row, err = h.publishMedia(context.WithoutCancel(ctx), directory, bytes.NewReader(data), opts, q.Get("now").(float64))
			q.Set("media", h.mediaCheckpoint())
			if err != nil {
				return h.speechFault(ctx, q, err)
			}
		}
		q.Set("settling", true)
		if name == "create_speech_clone_prompt" {
			return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", "Reusable voice clone prompt created. Pass its asset ID as voice_clone_prompt to generate_speech in clone mode. No speech was generated or played.", "data", j.New("voice_clone_prompt", row["id"], "filename", row["filename"]))))
		}
		plan.Set("id", row["id"])
		q.Del("speechPublication")
		q.Set("stage", "speech-ready")
	case "speech-ready":
		if plan.Get("autoPlay") == true {
			kind := "speech-playback"
			if plan.Get("output") == "phone" {
				kind = "display-speech"
			}
			return h.speechEffect(ctx, q, j.New("kind", kind, "speech", plan.Get("speech"), "controls", plan.Get("controls")), "speech-played")
		}
		q.Set("speechRaw", j.New())
		q.Set("stage", "speech-played")
	case "speech-played":
		return h.finishSpeechClip(ctx, q)
	case "speech-voices":
		return h.retainToolReply(ctx, q, j.New("result", stringValue(q.Get("speechDoc"))+"\n\n"+string(j.Encode(q.Get("speechRaw")))))
	case "speech-json-error":
		message := stringValue(q.Get("speechRaw"))
		if message == "" {
			message = "Speech JSON is invalid"
		}
		return h.speechFailure(ctx, q, j.New("error", message, "name", "SyntaxError"))
	default:
		return h.speechFailure(ctx, q, j.New("error", "Unknown speech tool continuation"))
	}
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) speechReferenceReady(ctx context.Context, q, input *j.Object) *j.Object {
	if recipe := input.Get("reference_recipe"); recipe != nil {
		return h.speechEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "speech-reference-wav", "input", recipe)), "speech-reference")
	}
	if q.Get("op") == "create_speech_clone_prompt" {
		return h.speechEffect(ctx, q, j.New("kind", "audio-request", "request", j.New("op", "clone-prompt", "input", input)), "speech-clone-output")
	}
	q.Set("stage", "speech-filename")
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) finishSpeechClip(ctx context.Context, q *j.Object) *j.Object {
	plan := objectValue(q.Get("speechPlan"))
	metadata := objectValue(q.Get("speechRaw"))
	if metadata == nil {
		metadata = j.New()
	}
	ok := true
	text := "Speech ready. Automatic playback is disabled; Play generates and streams it."
	if plan.Get("autoPlay") == true {
		text = "Speech streamed on Clara."
		if plan.Get("output") == "phone" {
			text = "Speech streamed on the phone."
		}
		if message := q.Get("speechPlaybackError"); message != nil {
			ok = message == "Playback stopped"
			text = "Speech stopped. Replay data kept in the message."
			if !ok {
				text = "Speech playback failed: " + j.String(message) + ". Use Play to retry deliberately. Do not automatically repeat the passage."
			}
		}
	}
	if metadata.Get("finish_reason") == "length" {
		text += " The token budget was reached; this passage may be incomplete."
	}
	key := "asset_id"
	attachment := j.New("assetId", plan.Get("id"), "transcript", plan.Get("text"))
	if plan.Get("embedded") == true {
		key = "speech_id"
		attachment.Set("speech", toolSpeechSettings(objectValue(plan.Get("speech"))))
	}
	result := j.New("ok", ok, "text", text, "data", j.New(key, plan.Get("id"), "speech", true, "played", plan.Get("autoPlay") == true && ok && len(metadata.Keys()) > 0).Merge(metadata), "attachments", []any{attachment})
	if q.Get("speechBatch") != true {
		return h.retainToolReply(ctx, q, j.New("result", result))
	}
	clips := append(values(q.Get("speechClips")), result)
	q.Set("speechClips", clips)
	if !ok || len(clips) == len(values(q.Get("speechEntries"))) {
		return h.retainToolReply(ctx, q, j.New("result", speechBatchResult(clips, ok)))
	}
	for _, field := range []string{"speechPlan", "speechRaw", "speechPublication", "speechPlaybackError"} {
		q.Del(field)
	}
	q.Set("stage", "speech-entry")
	return h.retainToolReply(ctx, q, j.New("next", q))
}
