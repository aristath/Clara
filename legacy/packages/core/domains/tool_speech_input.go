package domains

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

const speechRecipeMIME = "audio/vnd.clara.speech+json"
const speechCloneMIME = "application/vnd.clara.voice-clone-prompt+json"

// Embedded speech carries delivery choices rather than a persisted audio file.
func isToolSpeechSettings(value any) bool {
	settings, ok := value.(*j.Object)
	if !ok || settings == nil {
		return false
	}
	_, language := settings.Get("language").(string)
	return language && slices.Contains([]string{"custom", "design", "clone"}, j.String(settings.Get("mode")))
}

func toolSpeechSettings(input *j.Object) *j.Object {
	settings := j.New("mode", input.Get("mode"), "language", input.Get("language"))
	for _, field := range []string{"voice", "instructions", "voice_description", "voice_clone_prompt"} {
		if truthy(input.Get(field)) {
			settings.Set(field, input.Get(field))
		}
	}
	return settings
}

func isToolSpeechPlayback(value any) bool {
	input := objectValue(value)
	text, ok := input.Get("text").(string)
	return isToolSpeechSettings(value) && ok && j.Trim(text) != ""
}

type speechJSONError struct{ text string }

func (e speechJSONError) Error() string { return "Speech JSON is invalid" }

func parseSpeechJSON(data []byte) (any, error) {
	data, err := unicode.UTF8.NewDecoder().Bytes(data)
	if err != nil {
		return nil, err
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, speechJSONError{string(data)}
	}
	return value, nil
}

func readSpeechFile(path string, limit int64, exceeded string) ([]byte, error) {
	file, _, err := storage.OpenReadFile(path)
	if err != nil {
		return nil, mediaSourceError(err, path, "open")
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, mediaSourceError(err, path, "read")
	}
	if int64(len(data)) > limit {
		return nil, errors.New(exceeded)
	}
	return data, nil
}

func (h *Handler) speechProperties() (*j.Object, error) {
	entries, err := h.toolEntries()
	if err != nil {
		return nil, err
	}
	for _, value := range entries {
		entry := objectValue(value)
		if entry.Get("name") == "generate_speech" {
			return toolProperties(objectValue(entry.Get("definition"))), nil
		}
	}
	return nil, errors.New("Speech definition missing")
}

func (h *Handler) speechControls(args, properties *j.Object) (*j.Object, error) {
	controls := j.New()
	for _, field := range properties.Keys() {
		schema := objectValue(properties.Get(field))
		kind := schema.Get("type")
		if kind != "integer" && kind != "number" && kind != "boolean" {
			continue
		}
		var value any
		var err error
		if kind == "boolean" {
			value, err = h.toolBoolean(args.Get(field), field)
		} else {
			value, err = h.toolNumber(args, field)
		}
		if err != nil {
			return nil, err
		}
		if value == nil {
			continue
		}
		if kind != "boolean" {
			n := value.(float64)
			if kind == "integer" && n != math.Trunc(n) {
				return nil, fmt.Errorf("%s must be an integer", field)
			}
			if (schema.Has("minimum") && n < schema.Get("minimum").(float64)) || (schema.Has("maximum") && n > schema.Get("maximum").(float64)) || (schema.Has("exclusiveMinimum") && n <= schema.Get("exclusiveMinimum").(float64)) {
				return nil, fmt.Errorf("%s is outside its documented range", field)
			}
		}
		controls.Set(field, value)
	}
	return controls, nil
}

func (h *Handler) speechEntries(args, properties *j.Object) ([]any, bool, error) {
	for _, key := range args.Keys() {
		if !properties.Has(key) {
			return nil, false, fmt.Errorf("Unsupported speech parameter: %s", key)
		}
	}
	texts, batch := args.Get("text").([]any)
	if !batch {
		return []any{args}, false, nil
	}
	if len(texts) == 0 || len(texts) > 8 {
		return nil, true, errors.New("A speech batch must contain 1-8 texts")
	}
	entries := []any{}
	for index, text := range texts {
		if _, err := h.toolString(j.New("text", text), "text", true); err != nil {
			return nil, true, err
		}
		entry := args.Copy()
		entry.Set("text", text)
		for _, key := range []string{"language", "voice", "instructions", "voice_description", "reference_path", "reference_text", "filename", "voice_clone_prompt", "x_vector_only_mode"} {
			if values, ok := args.Get(key).([]any); ok {
				if len(values) != len(texts) && len(values) != 1 {
					return nil, true, fmt.Errorf("%s must be a scalar, singleton list, or match the number of texts", key)
				}
				entry.Set(key, values[min(index, len(values)-1)])
			}
		}
		if _, list := args.Get("filename").([]any); !list {
			filename, err := h.toolStringOr(args, "filename", "clara-speech.json")
			if err != nil {
				return nil, true, err
			}
			if strings.HasSuffix(strings.ToLower(filename), ".json") {
				filename = filename[:len(filename)-5] + fmt.Sprintf("-%d.json", index+1)
			}
			entry.Set("filename", filename)
		}
		entries = append(entries, entry)
	}
	return entries, true, nil
}

func (h *Handler) speechReference(args *j.Object) (*j.Object, error) {
	path, err := h.toolString(args, "reference_path", true)
	if err != nil {
		return nil, err
	}
	xVector, err := h.toolBoolean(args.Get("x_vector_only_mode"), "x_vector_only_mode")
	if err != nil {
		return nil, err
	}
	transcript, err := h.toolString(args, "reference_text", xVector != true)
	if err != nil {
		return nil, err
	}
	if len(j.CodeUnits(transcript)) > 2000 {
		return nil, errors.New("reference_text must be at most 2000 characters")
	}
	info, err := storage.Stat(path)
	if err != nil {
		return nil, mediaSourceError(err, path, "stat")
	}
	if !info.Mode().IsRegular() || info.Size() > 10*1024*1024 {
		return nil, errors.New("Reference must be a local audio file at most 10 MiB")
	}
	data, err := readSpeechFile(path, 10*1024*1024, "Reference audio exceeds 10 MiB")
	if err != nil {
		return nil, err
	}
	input := j.New()
	if args.Get("reference_text") != nil {
		input.Set("reference_text", transcript)
	}
	if xVector != nil {
		input.Set("x_vector_only_mode", xVector)
	}
	if strings.HasSuffix(path, ".json") {
		value, err := parseSpeechJSON(data)
		if err != nil {
			return nil, err
		}
		if !isToolSpeechPlayback(value) {
			return nil, errors.New("Reference JSON is not a speech recipe")
		}
		speech := objectValue(value)
		input.Set("reference_recipe", j.New("input", speech.Get("text")).Merge(toolSpeechSettings(speech)))
	} else {
		input.Set("reference_audio", base64.StdEncoding.EncodeToString(data))
	}
	return input, nil
}
