package helpers

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

var referenceLabel = regexp.MustCompile(`(?i)^REF[\s:_-]*(\d+)$`)
var referenceLabels = regexp.MustCompile(`(?i)\bREF[\s:_-]*(\d+)\b`)
var noReference = regexp.MustCompile(`(?i)\bNONE\b`)
var fenceStart = regexp.MustCompile("(?i)^\\s*```(?:json)?\\s*\\n?")
var fenceEnd = regexp.MustCompile("\\n?```\\s*$")
var promptVariable = regexp.MustCompile(`\{\{([a-z_]+)\}\}`)

func (h helper) candidates() ([]any, error) {
	v, err := read(h.local("available-images.json"))
	if err != nil {
		return nil, err
	}
	images, ok := v.([]any)
	ids := map[string]bool{}
	if !ok {
		return nil, errors.New("Invalid identity-image catalog")
	}
	for _, value := range images {
		image := object(value)
		id := image.Get("id")
		_, description := image.Get("description").(string)
		if text(id) == "" || !description || ids[text(id)] {
			return nil, errors.New("Invalid identity-image catalog")
		}
		ids[text(id)] = true
	}
	return images, nil
}

func (h helper) selection() ([]any, error) {
	home := h.Env["PURPOSE"] == "home-setting"
	count := h.numberEnv("COUNT")
	name := "selected-image-ids.json"
	if home {
		name = "setting-selection.json"
	}
	value, err := read(h.local(name))
	if err != nil {
		return nil, err
	}
	if home {
		d := object(value)
		use, ok := d.Get("use_home").(bool)
		ids, isArray := d.Get("image_ids").([]any)
		required := 0
		if use {
			required = 1
		}
		if !ok || !isArray || len(ids) != required {
			return nil, errors.New("Home selection requires use_home boolean and exactly one image ID when true, none when false")
		}
		value = ids
	}
	selected, ok := value.([]any)
	valid := ok && (home || float64(len(selected)) == count)
	for _, id := range selected {
		valid = valid && nonempty(id)
	}
	if !valid {
		if home {
			return nil, errors.New("Selected home image ID must be a nonempty string")
		}
		label := numericLabel(count)
		if count == 3 {
			label = "three"
		}
		return nil, fmt.Errorf("Selected image IDs must be a JSON array of exactly %s nonempty strings", label)
	}
	if len(unique(selected)) != len(selected) {
		return nil, errors.New("Selected image IDs must not contain duplicates")
	}
	images, err := h.candidates()
	if err != nil {
		return nil, err
	}
	available := []any{}
	for _, image := range images {
		available = append(available, object(image).Get("id"))
	}
	for _, id := range selected {
		if !contains(available, id) {
			return nil, errors.New("Selected image IDs must come from available-images.json")
		}
	}
	return selected, nil
}

func (h helper) saveSelectionResponse() error {
	data, err := storage.ReadFile(h.local("selection-response.txt"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	images, err := h.candidates()
	if err != nil {
		return err
	}
	resolve := func(v any) any {
		match := referenceLabel.FindStringSubmatch(referenceText(j.Trim(text(v))))
		if match != nil {
			index, e := strconv.Atoi(match[1])
			if e == nil && index > 0 && index <= len(images) {
				return object(images[index-1]).Get("id")
			}
		}
		return v
	}
	raw := j.UTF8(string(data))
	parsed, _ := parse(fenceEnd.ReplaceAllString(fenceStart.ReplaceAllString(raw, ""), ""))
	home := h.Env["PURPOSE"] == "home-setting"
	var decision any
	if ids, ok := parsed.([]any); ok {
		selected := []any{}
		for _, id := range ids {
			selected = append(selected, resolve(id))
		}
		decision = selected
		if home {
			decision = j.New("use_home", true, "image_ids", selected)
		}
	} else if home && object(parsed) != nil {
		d := object(parsed).Copy()
		if ids, ok := d.Get("image_ids").([]any); ok {
			selected := []any{}
			for _, id := range ids {
				selected = append(selected, resolve(id))
			}
			d.Set("image_ids", selected)
		}
		decision = d
	} else {
		labels := []any{}
		for _, match := range referenceLabels.FindAllString(referenceText(raw), -1) {
			labels = append(labels, resolve(match))
		}
		none := noReference.MatchString(raw)
		if home && none && len(labels) > 0 {
			return errors.New("Conflicting environment reference selection")
		}
		decision = labels
		if home {
			decision = j.New("use_home", !none, "image_ids", labels)
		}
	}
	name := "selected-image-ids.json"
	if home {
		name = "setting-selection.json"
	}
	return h.write(name, decision)
}

func (h helper) selectionPrompt(images []any) (string, error) {
	home := h.Env["PURPOSE"] == "home-setting"
	rawCount := h.numberEnv("COUNT")
	count := int(rawCount)
	file := "select-images.md"
	if home {
		file = "select-setting.md"
	} else if h.Env["KIND"] == "dog" {
		file = "select-dogs.md"
	}
	data, err := storage.ReadFile(h.definition(file))
	if err != nil {
		return "", err
	}
	labels := []string{}
	for i := 0; i < count; i++ {
		labels = append(labels, fmt.Sprintf("REF%d", i+1))
	}
	candidates := []any{}
	for i, value := range images {
		candidates = append(candidates, j.New("reference", fmt.Sprintf("REF%d", i+1), "description", object(value).Get("description")))
	}
	counts := []string{"", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"}
	context := map[string]string{"order_instructions": "best match first, then remaining matches in descending usefulness", "example_labels": strings.Join(labels, ", "), "candidates_json": string(j.Encode(candidates))}
	if rawCount == float64(count) && count >= 0 && count < len(counts) {
		context["count_label"] = counts[count]
	}
	if v, ok := h.Env["PERSON"]; ok {
		context["person_json"] = j.Quote(v)
	}
	if v, ok := h.Env["prompt"]; ok {
		context["scene_json"] = j.Quote(v)
	}
	return promptVariable.ReplaceAllStringFunc(j.UTF8(string(data)), func(placeholder string) string {
		key := promptVariable.FindStringSubmatch(placeholder)[1]
		if value, ok := context[key]; ok {
			return value
		}
		return placeholder
	}), nil
}

func (h helper) identity() (any, error) {
	switch h.Env["OPERATION"] {
	case "prepare":
		images, err := h.candidates()
		if err != nil {
			return nil, err
		}
		if h.Env["PURPOSE"] != "home-setting" {
			if len(images) == 0 {
				return nil, fmt.Errorf("No identity-seed images are available for person %s", h.Env["PERSON"])
			}
			if float64(len(images)) < envNumber(h.Env["COUNT"]) {
				return nil, fmt.Errorf("Not enough distinct references for %s: requested %s, available %d", h.Env["PERSON"], h.Env["COUNT"], len(images))
			}
		}
		prompt, err := h.selectionPrompt(images)
		return j.New("candidates", images, "prompt", prompt), err
	case "read-selection":
		if err := h.saveSelectionResponse(); err != nil {
			return nil, err
		}
		return h.selection()
	case "save-result":
		ids, err := h.selection()
		if err != nil {
			return nil, err
		}
		value, err := read(h.local("resolved-images.json"))
		if err != nil {
			return nil, err
		}
		images, ok := value.([]any)
		valid := ok && len(images) == len(ids)
		for i, image := range images {
			if i >= len(ids) || object(image).Get("id") != ids[i] {
				valid = false
			}
		}
		if !valid {
			return nil, errors.New("Resolved identity images do not match the selected IDs")
		}
		return h.output("result.json", images)
	}
	return nil, errors.New("Unknown identity-image file operation")
}

func referenceText(value string) string {
	return strings.Map(func(r rune) rune {
		if j.Trim(string(r)) == "" {
			return ' '
		}
		return r
	}, value)
}
