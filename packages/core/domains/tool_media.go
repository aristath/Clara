package domains

import (
	"context"
	"fmt"
	"math"
	"path/filepath"
	"slices"
	"strings"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

var mediaGenerationFields = []string{"datetime", "sha256", "tool", "prompt", "job_id", "backend_job_id", "session_id", "generation_parameters"}
var mediaToolFields = append([]string{"id", "filename", "description", "people", "tags", "path", "url", "width", "height", "mimeType", "sizeBytes", "source", "createdAt"}, mediaGenerationFields...)
var mediaRankingFields = []string{"matched_keywords", "match_count"}

func selectedMediaFields(args *j.Object, ranked bool) ([]string, error) {
	if !args.Has("fields") {
		return nil, nil
	}
	available := slices.Clone(mediaToolFields)
	if ranked {
		available = append(available, mediaRankingFields...)
	}
	rows, ok := args.Get("fields").([]any)
	invalid := fmt.Errorf(`fields must be a nonempty array of media field names, or ["all"]`)
	if !ok || len(rows) == 0 {
		return nil, invalid
	}
	fields := []string{}
	for _, value := range rows {
		name, ok := value.(string)
		if !ok || name != "all" && !slices.Contains(available, name) {
			return nil, invalid
		}
		if !slices.Contains(fields, name) {
			fields = append(fields, name)
		}
	}
	if slices.Contains(fields, "all") {
		if len(rows) != 1 {
			return nil, fmt.Errorf(`Use ["all"] alone to select every field`)
		}
		return available, nil
	}
	return fields, nil
}

func (h *Handler) mediaTool(ctx context.Context, user string, input *j.Object) *j.Object {
	if err := h.observeMedia(input.Get("media")); err != nil {
		return mediaReply(nil, err)
	}
	value, err := h.mediaToolValue(ctx, user, input)
	reply := mediaReply(value, err)
	reply.Set("media", h.mediaCheckpoint())
	return reply
}

func (h *Handler) mediaToolValue(ctx context.Context, user string, input *j.Object) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	args := objectValue(input.Get("args"))
	name := stringValue(input.Get("op"))
	scope, _ := plainMedia(input.Get("scope")).(media.Record)
	run := func(op string, fields media.Record) (any, error) {
		q := media.Record{}
		for k, v := range scope {
			q[k] = v
		}
		for k, v := range fields {
			q[k] = v
		}
		return h.mediaRun(ctx, user, op, q)
	}
	readPreset := func(op, id string) (any, error) {
		value, err := h.callback(ctx, "mediaBreathing", user, j.New("op", op, "id", id))
		if err != nil {
			return nil, err
		}
		if reply := objectValue(orderedMedia(value)); reply.Get("error") != nil {
			return nil, fmt.Errorf("%s", stringValue(reply.Get("error")))
		}
		return plainMedia(value), nil
	}
	presets := func() (any, error) {
		if data := objectValue(input.Get("context")); data.Has("presetFiles") {
			return plainMedia(data.Get("presetFiles")), nil
		}
		value, err := readPreset("list", "")
		if err == nil {
			if _, ok := value.([]any); !ok {
				return nil, fmt.Errorf("Breathing preset inventory is unavailable")
			}
		}
		return value, err
	}
	get := func(id string, details bool) (media.Record, error) {
		if strings.HasPrefix(id, "breathing:") {
			value, err := readPreset("get", id)
			if err != nil || value == nil {
				return nil, err
			}
			preset, _ := plainMedia(value).(media.Record)
			directory := stringValue(objectValue(input.Get("context")).Get("breathingDirectory"))
			if directory == "" {
				directory = filepath.Join(h.root, "users", user, "breathing-presets")
			}
			path := filepath.Join(directory, stringValue(preset["filename"]))
			if details {
				return media.PresetDetails(preset, path)
			}
			return media.Record{"asset": media.PresetAsset(preset), "path": path}, nil
		}
		op := "asset-file"
		if details {
			op = "asset-details"
		}
		value, err := run(op, media.Record{"id": id})
		record, _ := value.(media.Record)
		return record, err
	}
	project := func(asset media.Record, fields []string, path string) (*j.Object, error) {
		data := orderedMedia(asset).(*j.Object)
		for _, key := range []string{"description", "people", "tags"} {
			if data.Get(key) == nil {
				if key == "description" {
					data.Set(key, "")
				} else {
					data.Set(key, []any{})
				}
			}
		}
		if slices.ContainsFunc(fields, func(field string) bool { return slices.Contains(mediaGenerationFields, field) }) {
			details, err := get(stringValue(asset["id"]), true)
			if err != nil {
				return nil, err
			}
			for k, v := range details {
				data.Set(k, orderedMedia(v))
			}
		} else if slices.Contains(fields, "path") {
			if path == "" {
				file, err := get(stringValue(asset["id"]), false)
				if err != nil {
					return nil, err
				}
				path = stringValue(file["path"])
			}
			var value any = path
			if path == "" {
				value = nil
			}
			data.Set("path", value)
		}
		result := j.New()
		for _, field := range fields {
			result.Set(field, data.Get(field))
		}
		return result, nil
	}
	switch name {
	case "view_video":
		id, err := h.toolString(args, "asset_id", true)
		if err != nil {
			return nil, err
		}
		value, err := run("asset-file", media.Record{"id": id})
		if err != nil {
			return nil, err
		}
		file, _ := value.(media.Record)
		asset, _ := file["asset"].(media.Record)
		if asset == nil || !media.TemporalVisual(stringValue(asset["mimeType"])) {
			return nil, fmt.Errorf("view_video requires an owned video or GIF asset")
		}
		if _, err := storage.Stat(stringValue(file["path"])); err != nil {
			return nil, err
		}
		return j.New("ok", true, "text", fmt.Sprintf("Video loaded for visual inspection: %s (asset_id: %s).", stringValue(asset["filename"]), stringValue(asset["id"])), "attachments", []any{j.New("assetId", asset["id"], "alt", asset["filename"])}), nil
	case "get_available_assets_tags":
		tag, err := h.toolString(args, "existing_tag", true)
		if err != nil {
			return nil, err
		}
		files, err := presets()
		if err != nil {
			return nil, err
		}
		tags, err := run("tags", media.Record{"tag": tag, "presets": files})
		if err != nil {
			return nil, err
		}
		list := values(orderedMedia(tags))
		return j.New("ok", true, "text", fmt.Sprintf("Found %d available tags.", len(list)), "data", j.New("tags", list)), nil
	case "media_get":
		id, err := h.toolString(args, "id", true)
		if err != nil {
			return nil, err
		}
		selected, err := selectedMediaFields(args, false)
		if err != nil {
			return nil, err
		}
		include, err := h.toolBoolean(args.Get("include_generation"), "include_generation")
		if err != nil {
			return nil, err
		}
		file, err := get(id, false)
		if err != nil {
			return nil, err
		}
		if file == nil {
			return j.New("ok", false, "text", fmt.Sprintf("Media '%s' not found.", id), "data", j.New("id", id)), nil
		}
		asset, _ := file["asset"].(media.Record)
		if selected == nil {
			selected = []string{"id", "filename", "description", "people", "tags", "path", "url"}
			for _, field := range []string{"width", "height"} {
				if asset[field] != nil {
					selected = append(selected, field)
				}
			}
			if include == true {
				selected = append(selected, "datetime", "tool", "prompt", "job_id", "session_id", "generation_parameters")
			}
		}
		data, err := project(asset, selected, stringValue(file["path"]))
		if err != nil {
			return nil, err
		}
		return j.New("ok", true, "text", fmt.Sprintf("Media details for %s.", stringValue(asset["filename"])), "data", data), nil
	case "media_list":
		kind, err := h.toolString(args, "kind", false)
		if err != nil {
			return nil, err
		}
		if args.Get("kind") == nil {
			kind = "all"
		}
		source, err := h.toolString(args, "source", false)
		if err != nil {
			return nil, err
		}
		if args.Get("source") == nil {
			source = "all"
		}
		if !slices.Contains([]string{"all", "image", "audio", "video", "other"}, kind) {
			return nil, fmt.Errorf("Invalid media kind")
		}
		if !slices.Contains([]string{"all", "generated", "uploaded"}, source) {
			return nil, fmt.Errorf("Invalid media source")
		}
		labels := func(field string) ([]string, error) {
			if !args.Has(field) {
				return []string{}, nil
			}
			return media.Labels(plainMedia(args.Get(field)), field)
		}
		keywords, err := labels("keywords")
		if err != nil {
			return nil, err
		}
		fields, err := selectedMediaFields(args, len(keywords) > 0)
		if err != nil {
			return nil, err
		}
		if fields == nil {
			fields = []string{"id", "filename"}
			if len(keywords) > 0 {
				fields = append(fields, mediaRankingFields...)
			}
		}
		tags, err := labels("tags")
		if err != nil {
			return nil, err
		}
		people, err := labels("people")
		if err != nil {
			return nil, err
		}
		pagination := func(field string, fallback, maximum float64) (float64, error) {
			value, err := h.toolNumber(args, field)
			if err != nil {
				return 0, err
			}
			number := fallback
			if value != nil {
				number = value.(float64)
			}
			minimum := float64(0)
			if field == "limit" {
				minimum = 1
			}
			if math.Trunc(number) != number || number < minimum || number > maximum {
				return 0, fmt.Errorf("%s must be an integer from %.0f to %.0f", field, minimum, maximum)
			}
			return number, nil
		}
		defaultLimit := float64(48)
		if len(keywords) > 0 {
			defaultLimit = 10
		}
		limit, err := pagination("limit", defaultLimit, 100)
		if err != nil {
			return nil, err
		}
		offset, err := pagination("offset", 0, 9007199254740991)
		if err != nil {
			return nil, err
		}
		search, err := h.toolString(args, "search", false)
		if err != nil {
			return nil, err
		}
		options := media.Record{"kind": kind, "source": source, "keywords": plainMedia(orderedMedia(keywords)), "tags": plainMedia(orderedMedia(tags)), "people": plainMedia(orderedMedia(people)), "limit": limit, "offset": offset}
		if args.Get("search") != nil {
			options["search"] = search
		}
		var files any = []any{}
		if (kind == "all" || kind == "audio") && source != "uploaded" {
			files, err = presets()
			if err != nil {
				return nil, err
			}
		}
		value, err := run("library-page", media.Record{"options": options, "presetFiles": files})
		if err != nil {
			return nil, err
		}
		page := objectValue(orderedMedia(value))
		items := values(page.Get("items"))
		out := []any{}
		for _, item := range items {
			asset, _ := plainMedia(item).(media.Record)
			row, err := project(asset, fields, "")
			if err != nil {
				return nil, err
			}
			out = append(out, row)
		}
		total := page.Get("total").(float64)
		var next any
		if offset+float64(len(items)) < total {
			next = offset + float64(len(items))
		}
		return j.New("ok", true, "text", fmt.Sprintf("Found %.0f media items; returned %d. Choose fields to retrieve other metadata, or use media_get for one item.", total, len(items)), "data", j.New("items", out, "total", total, "next_offset", next)), nil
	}
	return nil, fmt.Errorf("Unknown media tool: %s", name)
}
