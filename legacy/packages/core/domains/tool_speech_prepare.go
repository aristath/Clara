package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"path/filepath"
	"slices"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) prepareSpeechPlan(ctx context.Context, q, args, properties *j.Object) (*j.Object, error) {
	output, err := h.toolStringOr(args, "output", "clara")
	if err != nil {
		return nil, err
	}
	if !slices.Contains([]string{"clara", "phone"}, output) {
		return nil, errors.New("output must be clara or phone")
	}
	controls, err := h.speechControls(args, properties)
	if err != nil {
		return nil, err
	}
	text, err := h.toolString(args, "text", true)
	if err != nil {
		return nil, err
	}
	if len(j.CodeUnits(text)) > 2000 {
		return nil, errors.New("Speech text must be at most 2000 characters; split longer passages")
	}
	mode, err := h.toolStringOr(args, "mode", "custom")
	if err != nil {
		return nil, err
	}
	if !slices.Contains([]string{"custom", "design", "clone"}, mode) {
		return nil, errors.New("Invalid speech mode")
	}
	instructions, err := h.toolString(args, "instructions", false)
	if err != nil {
		return nil, err
	}
	if len(j.CodeUnits(instructions)) > 1000 {
		return nil, errors.New("instructions must be at most 1000 characters")
	}
	description, err := h.toolString(args, "voice_description", false)
	if err != nil {
		return nil, err
	}
	if args.Get("voice_description") != nil && (mode != "design" || len(j.CodeUnits(description)) > 1000) {
		return nil, errors.New("voice_description is supported only in design mode, at most 1000 characters")
	}
	language, err := h.toolStringOr(args, "language", "English")
	if err != nil {
		return nil, err
	}
	input := controls.Copy().Merge(j.New("input", text, "mode", mode, "language", language))
	for key, value := range map[string]string{"instructions": instructions, "voice_description": description} {
		if args.Get(key) != nil {
			input.Set(key, value)
		}
	}
	voice, err := h.toolString(args, "voice", false)
	if err != nil {
		return nil, err
	}
	if voice != "" && mode != "custom" {
		return nil, errors.New("voice is supported only in custom mode")
	}
	if j.Trim(voice) != "" {
		input.Set("voice", voice)
	}
	for _, field := range []string{"reference_path", "reference_text", "voice_clone_prompt"} {
		if _, err := h.toolString(args, field, false); err != nil {
			return nil, err
		}
	}
	xVector, err := h.toolBoolean(args.Get("x_vector_only_mode"), "x_vector_only_mode")
	if err != nil {
		return nil, err
	}
	if mode == "clone" {
		if j.Trim(instructions) != "" {
			return nil, errors.New("Clone mode does not support instructions")
		}
		if prompt := stringValue(args.Get("voice_clone_prompt")); prompt != "" {
			if args.Get("reference_path") != nil || args.Get("reference_text") != nil || xVector != nil {
				return nil, errors.New("voice_clone_prompt replaces reference_path, reference_text and x_vector_only_mode; do not combine them")
			}
			value, err := h.assetCall(ctx, q, "asset-file", media.Record{"id": prompt, "observed": true})
			if err != nil {
				return nil, err
			}
			file := objectValue(orderedMedia(value))
			asset := objectValue(file.Get("asset"))
			if asset == nil || stringValue(file.Get("path")) == "" || asset.Get("mimeType") != speechCloneMIME {
				return nil, errors.New("voice_clone_prompt must be an owned prompt asset ID from create_speech_clone_prompt")
			}
			if size, _ := asset.Get("sizeBytes").(float64); size > 1024*1024 {
				return nil, errors.New("Clone prompt exceeds 1 MiB")
			}
			data, err := readSpeechFile(stringValue(file.Get("path")), 1024*1024, "Clone prompt exceeds 1 MiB")
			if err != nil {
				return nil, err
			}
			decoded, err := parseSpeechJSON(data)
			if err != nil {
				return nil, err
			}
			input.Set("voice_clone_prompt", decoded)
		} else {
			reference, err := h.speechReference(args)
			if err != nil {
				return nil, err
			}
			input.Merge(reference)
		}
	} else if args.Get("reference_path") != nil || args.Get("reference_text") != nil || args.Get("voice_clone_prompt") != nil || xVector != nil {
		return nil, errors.New("Reference audio, prompt and x_vector_only_mode require clone mode")
	}
	return j.New("input", input, "controls", controls, "text", text, "output", output, "embedded", truthy(objectValue(q.Get("context")).Get("sessionId"))), nil
}

func (h *Handler) speechPublication(q *j.Object, data []byte, filename, mime string) *j.Object {
	context := objectValue(q.Get("context"))
	name := stringValue(q.Get("op"))
	parameters := objectValue(q.Get("args")).Copy()
	provenance := j.New("tool", name, "job_id", context.Get("parentJobId"), "session_id", context.Get("sessionId"))
	if name == "generate_speech" {
		plan := objectValue(q.Get("speechPlan"))
		parameters = objectValue(q.Get("speechEntry")).Copy().Merge(objectValue(plan.Get("input")))
		provenance.Set("prompt", plan.Get("text"))
	}
	provenance.Set("parameters", parameters)
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	return j.New("directory", filepath.Join(h.root, "users", user, "assets"), "data", base64.StdEncoding.EncodeToString(data), "options", j.New("id", uuid(), "filename", filename, "mimeType", mime, "source", "tool", "provenance", provenance, "buffer", true, "recover", true))
}
