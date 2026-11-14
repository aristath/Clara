package media

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"time"

	"github.com/aristath/go-media/filetype"
	storage "github.com/aristath/go-storage"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func UploadOptions(data []byte, filename, declared, source, id string) Record {
	if filename == "" {
		filename = "image"
	}
	mimeType := text(Sniff(data[:min(len(data), 64)]))
	if mimeType == "" {
		mimeType = trim(declared)
	}
	if mimeType == "" {
		switch strings.ToLower(filepath.Ext(filename)) {
		case ".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".heic", ".heif", ".svg":
			mimeType = filetype.MIME(filename)
		}
	}
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	return Record{"id": id, "filename": filename, "mimeType": mimeType, "source": source, "buffer": true}
}

func RequestedPrompt(provenance Record) any {
	p := object(provenance["parameters"])
	key := "prompt"
	if provenance["tool"] == "edit_image" {
		key = "instruction"
	}
	if value, ok := p[key].(string); ok {
		return value
	}
	if value, ok := provenance["prompt"].(string); ok {
		return value
	}
	return nil
}

func RecordedAdapters(provenance Record) any {
	p := object(provenance["parameters"])
	adapters, isArray := p["adapters"].([]any)
	if !isArray && !truth(p["style"]) && !truth(p["reid"]) {
		return nil
	}
	result := []any{}
	seen := map[string]bool{}
	for _, value := range append(append([]any{}, adapters...), p["style"], p["reid"]) {
		item := object(value)
		if item == nil {
			continue
		}
		if isNumber(item["strength"]) && number(item["strength"]) == 0 {
			continue
		}
		id, filename, name := text(item["id"]), text(item["filename"]), text(item["name"])
		if name == "" {
			name = id
			if name == "" {
				name = filename
			}
		}
		if name == "" {
			continue
		}
		var strength any
		if isNumber(item["strength"]) {
			strength = item["strength"]
		}
		identity := filename
		if identity == "" {
			identity = id
			if identity == "" {
				identity = name
			}
		}
		key, _ := encode([]any{identity, strength})
		if seen[string(key)] {
			continue
		}
		seen[string(key)] = true
		row := Record{"name": name}
		if id != "" {
			row["id"] = id
		}
		if filename != "" {
			row["filename"] = filename
		}
		if strength != nil {
			row["strength"] = strength
		}
		result = append(result, row)
	}
	return result
}

func AssetFromRecord(record Record, shared bool) Record {
	asset := Record{}
	for _, key := range []string{"id", "filename", "mimeType", "sizeBytes", "width", "height", "source", "createdAt", "people", "tags"} {
		asset[key] = cloneValue(record[key])
	}
	asset["url"] = "/api/assets/" + text(record["id"])
	asset["description"] = record["description"]
	if asset["description"] == nil {
		asset["description"] = ""
	}
	if _, err := RegenerationInput(text(record["mimeType"]), object(record["provenance"])); err == nil {
		asset["canRegenerate"] = true
	}
	if shared {
		asset["origin"] = "clara-subconscious"
	}
	return asset
}

func ValidateUpdate(value any) (Record, error) {
	input := object(value)
	if input == nil {
		return nil, errors.New("Expected media metadata")
	}
	patch := Record{}
	if v, exists := input["filename"]; exists {
		name, err := Filename(v)
		if err != nil {
			return nil, err
		}
		patch["filename"] = name
	}
	if v, exists := input["description"]; exists {
		if _, ok := v.(string); !ok {
			return nil, errors.New("description must be a string")
		}
		patch["description"] = v
	}
	for _, key := range []string{"people", "tags"} {
		if v, exists := input[key]; exists {
			labels, err := Labels(v, key)
			if err != nil {
				return nil, err
			}
			values := make([]any, len(labels))
			for i, label := range labels {
				values[i] = label
			}
			patch[key] = values
		}
	}
	if len(patch) == 0 {
		return nil, errors.New("Provide filename, description, people or tags")
	}
	return patch, nil
}

func truth(value any) bool {
	if value == nil {
		return false
	}
	if s, ok := value.(string); ok {
		return s != ""
	}
	if b, ok := value.(bool); ok {
		return b
	}
	if numberType(value) {
		return number(value) != 0 && !math.IsNaN(number(value))
	}
	return true
}

// Public details deliberately exclude the originating private session/job IDs.
func LibraryDetails(record Record, shared bool) Record {
	asset := AssetFromRecord(record, shared)
	p := object(record["provenance"])
	asset = libraryDetails(asset, p)
	asset["generationRequest"] = generationSettings(PublicProvenance(p, shared))
	return asset
}

func libraryDetails(asset, p Record) Record {
	asset["generationRequest"] = generationSettings(p)
	asset["adapters"] = RecordedAdapters(p)
	return asset
}

// generationSettings describes the effective generator inputs, not the retained
// execution bundle. Image settings contain the expanded prompt; returned
// parameters supply resolved values such as a randomly selected seed.
func generationSettings(provenance Record) Record {
	parameters := object(provenance["parameters"])
	result := Record{}
	for _, key := range []string{"prompt", "model", "width", "height", "steps", "guidance", "seed", "negative_prompt", "sampler", "scheduler", "reid_strength", "references", "fps", "frames", "duration_seconds", "include_audio", "include_reference_video_audio", "reference_image_size", "start_frame", "end_frame", "reference_images", "reference_videos", "reference_audios", "switch_step", "guidance_high", "guidance_low", "shift_high", "shift_low", "sampler_high", "sampler_low", "scheduler_high", "scheduler_low", "tile_size", "tile_overlap", "temporal_size", "temporal_overlap", "tiled_vae"} {
		if value, present := parameters[key]; present {
			result[key] = cloneValue(value)
		}
	}
	if prompt, ok := provenance["prompt"].(string); ok {
		result["prompt"] = prompt
	}
	if adapters, ok := parameters["adapters"].([]any); ok {
		selected := []any{}
		for _, value := range adapters {
			adapter := object(value)
			row := Record{}
			for _, key := range []string{"filename", "strength"} {
				if value, present := adapter[key]; present {
					row[key] = cloneValue(value)
				}
			}
			selected = append(selected, row)
		}
		result["adapters"] = selected
	}
	if len(result) == 0 {
		return nil
	}
	return result
}

func PublicProvenance(provenance Record, shared bool) Record {
	if provenance == nil {
		return nil
	}
	if !shared {
		return cloneRecord(provenance)
	}
	var prompt any
	if value, ok := provenance["prompt"].(string); ok {
		prompt = value
	}
	return Record{"tool": provenance["tool"], "prompt": prompt, "parameters": Record{"prompt": RequestedPrompt(provenance)}}
}

func TemporalVisual(mime string) bool {
	mime = strings.ToLower(strings.TrimSpace(strings.SplitN(mime, ";", 2)[0]))
	return strings.HasPrefix(mime, "video/") || mime == "image/gif"
}

var ErrMetadataChanged = errors.New("Media changed while the metadata edit was pending; current metadata was preserved")

func (e *Engine) Asset(q Record) (any, error) {
	op := text(q["op"])
	var patch Record
	var err error
	if op == "asset-update" {
		patch, err = ValidateUpdate(q["value"])
		if err != nil {
			return nil, err
		}
	}
	if text(q["id"]) == "" {
		return nil, nil
	}
	if _, retained := q["before"]; retained {
		q = cloneRecord(q)
		q["observed"] = true
	}
	rows, err := e.Visible(q, text(q["id"]))
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	visible := rows[0]
	directory := text(q["directory"])
	if visible.Shared {
		directory = text(q["sharedDirectory"])
	}
	r := visible.Record
	if op == "asset-update" {
		if before, retained := q["before"]; retained {
			original := object(before)
			if text(q["beforeOwner"]) != visible.Owner {
				return nil, ErrMetadataChanged
			}
			for _, field := range []string{"id", "storageKey", "imageApp", "sha256", "createdAt"} {
				same := reflect.DeepEqual(r[field], original[field])
				if field == "createdAt" {
					same = number(r[field]) == number(original[field])
				}
				if !same {
					return nil, ErrMetadataChanged
				}
			}
			applied := true
			for field, intended := range patch {
				applied = applied && reflect.DeepEqual(r[field], intended)
			}
			if applied {
				return AssetFromRecord(r, visible.Shared), storage.ConfirmPublication(filepath.Join(directory, text(r["id"])+".meta.json"))
			}
			for field := range patch {
				if !reflect.DeepEqual(r[field], original[field]) {
					return nil, ErrMetadataChanged
				}
			}
		}
		r, err = e.Catalog(directory).Update(text(r["id"]), patch)
		if err != nil || r == nil {
			return nil, err
		}
	}
	path := filepath.Join(directory, text(r["storageKey"]))
	if validImageReference(r) {
		path = ""
	}
	if op == "asset-path" {
		if validImageReference(r) {
			return text(r["id"]), nil
		}
		return path, nil
	}
	if op == "asset-provenance" {
		return PublicProvenance(object(r["provenance"]), visible.Shared), nil
	}
	if op == "library-details" {
		return LibraryDetails(r, visible.Shared), nil
	}
	asset := AssetFromRecord(r, visible.Shared)
	if op == "asset-file" {
		return Record{"asset": asset, "path": path, "imageApp": cloneValue(r["imageApp"]), "sha256": r["sha256"]}, nil
	}
	if op == "asset-sha" {
		asset["sha256"] = r["sha256"]
	}
	if op == "asset-details" {
		provenance := PublicProvenance(object(r["provenance"]), visible.Shared)
		return assetDetails(asset, path, r["sha256"], provenance)
	}
	return asset, nil
}

func assetDetails(asset Record, path string, sha any, provenance Record) (Record, error) {
	var date any
	if value, present := asset["createdAt"]; present {
		value, err := mediaDatetime(number(value))
		if err != nil {
			return nil, err
		}
		date = value
	}
	asset["path"], asset["datetime"], asset["sha256"] = path, date, sha
	for _, key := range []string{"tool", "prompt", "job_id", "backend_job_id", "session_id"} {
		asset[key] = provenance[key]
	}
	asset["generation_parameters"] = cloneValue(provenance["parameters"])
	return asset, nil
}

// Preset bytes and playback remain with the breathing host until M5. The media
// owner projects that host's inventory into the same public library contract.
func PresetAsset(preset Record) Record {
	id := "breathing:" + text(preset["filename"])
	asset := Record{"id": id, "filename": preset["displayName"], "mimeType": "audio/wav", "sizeBytes": preset["sizeBytes"], "url": "/api/media/" + url.QueryEscape(id), "source": "breathing", "createdAt": preset["createdAt"], "description": preset["description"], "people": cloneValue(preset["people"]), "tags": cloneValue(preset["tags"])}
	if asset["description"] == nil {
		asset["description"] = ""
	}
	if asset["people"] == nil {
		asset["people"] = []any{}
	}
	if asset["tags"] == nil {
		asset["tags"] = []any{}
	}
	return asset
}

func PresetLibraryDetails(preset Record) Record {
	return libraryDetails(PresetAsset(preset), object(preset["provenance"]))
}
func PresetDetails(preset Record, path string) (Record, error) {
	return assetDetails(PresetAsset(preset), path, nil, object(preset["provenance"]))
}

func mediaDatetime(milliseconds float64) (string, error) {
	if math.IsNaN(milliseconds) || math.IsInf(milliseconds, 0) || math.Abs(milliseconds) > 8640000000000000 {
		return "", errors.New("Invalid time value")
	}
	t := time.UnixMilli(int64(milliseconds)).UTC()
	if year := t.Year(); year < 0 || year > 9999 {
		return fmt.Sprintf("%+07d", year) + t.Format("-01-02T15:04:05.000Z"), nil
	}
	return t.Format("2006-01-02T15:04:05.000Z"), nil
}

func (e *Engine) Assets(q Record) ([]Record, error) {
	rows, err := e.Visible(q, "")
	if err != nil {
		return nil, err
	}
	collator := collate.New(language.Und)
	sort.SliceStable(rows, func(i, k int) bool {
		a, b := rows[i].Record, rows[k].Record
		if number(a["createdAt"]) != number(b["createdAt"]) {
			return number(a["createdAt"]) > number(b["createdAt"])
		}
		return collator.CompareString(text(a["id"]), text(b["id"])) < 0
	})
	end := min(100, len(rows))
	if value, ok := q["limit"]; ok {
		limit := number(value)
		if math.IsNaN(limit) {
			limit = 0
		}
		limit = math.Max(-float64(len(rows)), math.Min(float64(len(rows)), math.Trunc(limit)))
		end = sliceIndex(int(limit), len(rows))
	}
	assets := make([]Record, end)
	for i, row := range rows[:end] {
		assets[i] = AssetFromRecord(row.Record, row.Shared)
	}
	return assets, nil
}

func (e *Engine) LibraryPage(q Record) (Record, error) {
	if value, present := q["presetFiles"]; present {
		q = cloneRecord(q)
		presets := []any{}
		for _, preset := range list(value) {
			presets = append(presets, PresetAsset(object(preset)))
		}
		q["presets"] = presets
	}
	page, err := e.Library(q)
	if err != nil {
		return nil, err
	}
	items := []any{}
	for _, row := range page["items"].([]libraryItem) {
		asset := cloneRecord(row.Asset)
		if asset == nil {
			asset = AssetFromRecord(row.Record, row.Shared)
		}
		if row.Count != nil {
			asset["match_count"] = *row.Count
			asset["matched_keywords"] = row.Matched
		}
		items = append(items, asset)
	}
	page["items"] = items
	return page, nil
}
