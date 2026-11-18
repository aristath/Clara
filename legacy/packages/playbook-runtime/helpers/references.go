package helpers

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"golang.org/x/text/unicode/norm"
)

var entityID = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

func entityKey(s string) string {
	return strings.ReplaceAll(cases.Lower(language.Und).String(j.Trim(norm.NFKC.String(s))), "ς", "σ")
}

func (h helper) entities() ([]any, error) {
	requested := []any{"Clara"}
	if raw, ok := h.Env["entities"]; ok {
		v, err := parse(raw)
		if err != nil {
			return nil, err
		}
		var valid bool
		requested, valid = v.([]any)
		if !valid {
			return nil, errors.New("entities must be an array of nonempty entity names")
		}
	}
	for _, v := range requested {
		if !nonempty(v) {
			return nil, errors.New("entities must be an array of nonempty entity names")
		}
	}
	core, err := read(filepath.Join(h.Env["CLARA_APP_ROOT"], "data/reference-entities.json"))
	if err != nil {
		return nil, err
	}
	local, err := read(filepath.Join(h.Env["CLARA_DATA_DIR"], "users", h.Env["CLARA_USER_ID"], "reference-entities.json"))
	if errors.Is(err, os.ErrNotExist) {
		local = j.New("version", 1, "entities", []any{})
		err = nil
	}
	if err != nil {
		return nil, err
	}
	entries := j.New()
	for _, registry := range []any{core, local} {
		o := object(registry)
		items, ok := o.Get("entities").([]any)
		if o.Get("version") != float64(1) || !ok {
			return nil, errors.New("Invalid reference entity registry")
		}
		for _, v := range items {
			raw := object(v)
			id := text(raw.Get("id"))
			if !entityID.MatchString(id) {
				return nil, errors.New("Invalid reference entity ID")
			}
			entries.Set(id, j.New("minimumReferences", 1, "preferredReferences", 3, "aliases", []any{}).Merge(object(entries.Get(id))).Merge(raw))
		}
	}
	names := map[string]*j.Object{}
	for _, v := range entries.Values() {
		e := object(v)
		aliases, ok := e.Get("aliases").([]any)
		_, instructions := e.Get("instructions").(string)
		valid := contains([]any{"human", "dog"}, e.Get("kind")) && nonempty(e.Get("name")) && nonempty(e.Get("person")) && ok && (!e.Has("instructions") || instructions) && j.SafeInteger(e.Get("minimumReferences")) && number(e.Get("minimumReferences")) >= 1 && j.SafeInteger(e.Get("preferredReferences")) && number(e.Get("preferredReferences")) >= number(e.Get("minimumReferences")) && number(e.Get("preferredReferences")) <= 10
		for _, a := range aliases {
			valid = valid && nonempty(a)
		}
		if !valid {
			return nil, fmt.Errorf("Invalid reference metadata for %s", text(e.Get("id")))
		}
		for _, v := range append([]any{e.Get("id"), e.Get("name"), e.Get("person")}, aliases...) {
			name := text(v)
			key := entityKey(name)
			if prior := names[key]; prior != nil && prior.Get("id") != e.Get("id") {
				return nil, fmt.Errorf("Ambiguous reference entity alias: %s", name)
			}
			names[key] = e
		}
	}
	resolved := j.New()
	for _, v := range requested {
		name := text(v)
		e := names[entityKey(name)]
		if e == nil {
			return nil, fmt.Errorf("Unknown reference entity: %s. Configure its person label and human/dog kind in reference-entities.json.", name)
		}
		id := text(e.Get("id"))
		if !resolved.Has(id) {
			resolved.Set(id, e.Copy().Merge(j.New("requestedNames", []any{})))
		}
		target := object(resolved.Get(id))
		target.Set("requestedNames", append(array(target.Get("requestedNames")), name))
	}
	return resolved.Values(), nil
}

func (h helper) references() (any, error) {
	switch h.Env["OPERATION"] {
	case "prepare":
		prompt := h.Env["prompt"]
		if j.Trim(prompt) == "" {
			return nil, errors.New("Reference planning requires a nonempty inputs.prompt")
		}
		medium := h.Env["medium"]
		if medium != "" && medium != "image" && medium != "video" {
			return nil, errors.New("Reference medium must be image or video")
		}
		style := j.Trim(h.Env["style"])
		if style == "" {
			style = "clara-anime"
		}
		if !entityID.MatchString(style) {
			return nil, fmt.Errorf("Unknown image style preset: %s", style)
		}
		preset, err := read(filepath.Join(h.Env["CLARA_APP_ROOT"], "data/image-styles", style+".json"))
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("Unknown image style preset: %s: %w", style, err)
		}
		if err != nil {
			return nil, err
		}
		if object(preset).Get("id") != style || !nonempty(object(preset).Get("instructions")) {
			return nil, errors.New("Invalid image style preset")
		}
		count := 2.
		if raw := j.Trim(h.Env["count"]); raw != "" {
			count = envNumber(raw)
		}
		limit := 9.
		if medium != "" {
			limit = 10
		}
		if !j.SafeInteger(count) || count < 1 || count > limit {
			return nil, fmt.Errorf("Reference count must be an integer from 1 to %g", limit)
		}
		entities, err := h.entities()
		if err != nil {
			return nil, err
		}
		for _, v := range entities {
			object(v).Set("minimumReferences", count)
			object(v).Set("preferredReferences", count)
		}
		request := j.New("prompt", prompt)
		if medium != "" {
			request.Set("medium", medium)
		}
		capacity := 9
		if medium == "image" {
			capacity = 10
		}
		return h.output("request.json", request.Merge(j.New("style", style, "instructions", object(preset).Get("instructions"), "entities", entities, "capacity", capacity)))
	case "allocate", "compose":
		v, err := parse(h.Env["REQUEST"])
		if err != nil {
			return nil, err
		}
		request := object(v)
		entities, ok := request.Get("entities").([]any)
		if !ok || !j.SafeInteger(request.Get("capacity")) || number(request.Get("capacity")) < 0 {
			return nil, errors.New("Invalid frozen reference request")
		}
		for _, v := range entities {
			e := object(v)
			if e == nil || !nonempty(e.Get("id")) {
				return nil, errors.New("Invalid frozen reference entity")
			}
		}
		setting, err := parse(h.Env["SETTING_REFERENCES"])
		if err != nil {
			return nil, err
		}
		if err = validateImages(setting, -1, "home setting"); err != nil {
			return nil, err
		}
		if h.Env["OPERATION"] == "compose" {
			return h.composeReferences(request, array(setting))
		}
		v, err = parse(h.Env["COUNTS"])
		if err != nil {
			return nil, err
		}
		counts, ok := v.([]any)
		entities = array(request.Get("entities"))
		valid := ok && len(counts) == len(entities)
		for _, count := range counts {
			valid = valid && j.SafeInteger(count) && number(count) >= 0
		}
		if !valid {
			return nil, errors.New("Invalid entity catalog counts")
		}
		allocated := []any{}
		remaining := number(request.Get("capacity")) - float64(len(array(setting)))
		for i, v := range entities {
			e := object(v)
			if !j.SafeInteger(e.Get("minimumReferences")) || !j.SafeInteger(e.Get("preferredReferences")) || number(e.Get("minimumReferences")) < 1 || number(e.Get("preferredReferences")) < number(e.Get("minimumReferences")) {
				return nil, errors.New("Invalid frozen reference allocation")
			}
			if number(counts[i]) < number(e.Get("minimumReferences")) {
				return nil, fmt.Errorf("Missing required references for %s: need %s, available %s", text(e.Get("name")), j.String(e.Get("minimumReferences")), j.String(counts[i]))
			}
			allocated = append(allocated, e.Copy().Merge(j.New("count", e.Get("minimumReferences"), "desired", math.Min(number(e.Get("preferredReferences")), number(counts[i])))))
			remaining -= number(e.Get("minimumReferences"))
		}
		if remaining < 0 {
			medium := fallback(request.Get("medium"), "MiniMax")
			return nil, fmt.Errorf("Reference capacity exceeded: %s allows %s images; all requested entities and the selected home setting cannot fit. No entity was dropped.", text(medium), j.String(request.Get("capacity")))
		}
		for {
			added := false
			for _, v := range allocated {
				e := object(v)
				if remaining > 0 && number(e.Get("count")) < number(e.Get("desired")) {
					e.Set("count", number(e.Get("count"))+1)
					remaining--
					added = true
				}
			}
			if !added {
				break
			}
		}
		return h.output("allocation.json", j.New("entities", allocated, "setting_images", setting, "capacity", request.Get("capacity")))
	}
	return nil, errors.New("Unknown reference planning operation")
}

func (h helper) composeReferences(request *j.Object, setting []any) (any, error) {
	v, err := parse(h.Env["SUBJECT_REFERENCES"])
	if err != nil {
		return nil, err
	}
	subjects, ok := v.([]any)
	entities := array(request.Get("entities"))
	valid := ok && len(subjects) == len(entities)
	for i, s := range subjects {
		if i >= len(entities) || !nonempty(object(s).Get("id")) || object(s).Get("id") != object(entities[i]).Get("id") {
			valid = false
		}
	}
	if !valid {
		return nil, errors.New("Entity order differs from the frozen request")
	}
	references := []any{}
	for _, v := range subjects {
		e := object(v)
		if !j.SafeInteger(e.Get("count")) || number(e.Get("count")) < 0 {
			return nil, fmt.Errorf("Invalid %s reference images", text(e.Get("name")))
		}
		if err := validateImages(e.Get("images"), int(number(e.Get("count"))), text(e.Get("name"))); err != nil {
			return nil, err
		}
		for _, image := range array(e.Get("images")) {
			id := object(image).Get("id")
			if !contains(references, id) {
				references = append(references, id)
			}
		}
	}
	for _, image := range setting {
		id := object(image).Get("id")
		if !contains(references, id) {
			references = append(references, id)
		}
	}
	if float64(len(references)) > number(request.Get("capacity")) {
		return nil, errors.New("Selected references exceed generation capacity")
	}
	image := request.Get("medium") == "image"
	label := func(id string) string {
		index := 0
		for i, key := range references {
			if key == id {
				index = i + 1
				break
			}
		}
		if image {
			return fmt.Sprintf("<image%d>", index)
		}
		return fmt.Sprintf("<Picture %d>", index)
	}
	prompt := text(request.Get("prompt"))
	if !image {
		prompt = "Action and setting: " + prompt
	}
	sections := []string{prompt, "Style instructions:\n" + text(request.Get("instructions"))}
	names := []string{}
	for _, v := range subjects {
		e := object(v)
		name := text(e.Get("name"))
		names = append(names, name)
		labels := []string{}
		for _, im := range array(e.Get("images")) {
			labels = append(labels, label(text(object(im).Get("id"))))
		}
		requested := []string{}
		for _, n := range unique(array(e.Get("requestedNames"))) {
			requested = append(requested, string(j.Encode(n)))
		}
		var identity, anatomy string
		if e.Get("kind") == "human" {
			identity = fmt.Sprintf("Identity reference for %s, the person requested as %s: %s. Preserve this person's recognizable face, facial proportions, hair and defining appearance from their own references.", name, strings.Join(requested, ", "), strings.Join(labels, ", "))
			anatomy = fmt.Sprintf("Human anatomy for %s: natural posture, exactly two arms, proportioned hands with five fingers each and natural grips; no extra limbs or duplicated fingers.", name)
		} else {
			identity = fmt.Sprintf("Identity reference for %s, the dog requested as %s: %s. Preserve this dog's recognizable coat, markings, muzzle, ears and body proportions from their own references.", name, strings.Join(requested, ", "), strings.Join(labels, ", "))
			anatomy = fmt.Sprintf("Dog anatomy for %s: natural canine proportions, four legs and paws, a muzzle and canine movement; no human hands, fingers or human body substituted for the dog.", name)
		}
		sections = append(sections, identity+" "+text(e.Get("instructions"))+" Follow the requested scene, pose and expression. Do not blend this identity with other subjects or turn its references into extra subjects, panels or a collage.", anatomy)
	}
	if len(setting) > 0 {
		sections = append(sections, label(text(object(setting[0]).Get("id")))+": Environment reference for the household's home. Use the relevant room or garden, furnishings, materials and spatial arrangement. Place the requested subjects naturally in this environment, following the scene's action and camera framing. This establishes the setting, not a subject's identity; do not add people or animals from a reference or turn references into collage panels. It does not prescribe the camera composition or a mandatory opening frame.")
	}
	if !image {
		sections = append(sections, "Choose a medium or wider shot that establishes the requested setting and clearly shows the action. Keep relevant hands, paws and held or interacted-with objects visible when the action requires them. Animate continuously with coherent temporal motion and subtle natural secondary movement. Preserve each requested subject's identity, appropriate anatomy, illustration style, clothing or coat, and environment consistently throughout the clip. Do not use a reference as a mandatory opening frame.")
	}
	prompt = strings.Join(sections, "\n\n")
	if !image && len(j.CodeUnits(prompt)) > 16000 {
		return nil, errors.New("Combined prompt must be at most 16000 characters")
	}
	medium := text(fallback(request.Get("medium"), "video"))
	alt := "Generated " + medium
	if len(names) > 0 {
		alt += " of " + strings.Join(names, " and ")
	}
	prefix := medium
	if len(subjects) == 1 {
		prefix = text(object(subjects[0]).Get("id"))
	}
	return h.output("result.json", j.New("entities", subjects, "setting_images", setting, "reference_ids", references, "prompt", prompt, "style", request.Get("style"), "alt", alt, "filename_prefix", prefix))
}
