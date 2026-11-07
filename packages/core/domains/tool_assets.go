package domains

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

var imageDataURL = regexp.MustCompile(`(?s)^data:([^;,]+);base64,(.+)$`)

func mediaSourceError(err error, path, op string) error {
	var number syscall.Errno
	if !errors.As(err, &number) {
		return err
	}
	code := map[syscall.Errno]string{syscall.ENOENT: "ENOENT", syscall.EACCES: "EACCES", syscall.ENOTDIR: "ENOTDIR", syscall.EISDIR: "EISDIR"}[number]
	if code == "" {
		return err
	}
	message := number.Error()
	if number == syscall.EISDIR {
		message = "illegal operation on a directory"
	}
	return fmt.Errorf("%s: %s, %s '%s'", code, message, op, path)
}

func imageFilenameMIME(filename string) string {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".svg":
		return "image/svg+xml"
	}
	return ""
}

func (h *Handler) beginAssetTool(ctx context.Context, q *j.Object) *j.Object {
	q.Set("stage", "asset-prepare")
	return h.assetToolStep(ctx, q)
}

func (h *Handler) assetCall(ctx context.Context, q *j.Object, op string, fields media.Record) (any, error) {
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	value, err := h.mediaRun(ctx, user, op, fields)
	q.Set("media", h.mediaCheckpoint())
	return value, err
}

func (h *Handler) assetToolFailure(ctx context.Context, q *j.Object, err error) *j.Object {
	var published *media.PublishedError
	if errors.As(err, &published) {
		q.Set("settling", true)
	}
	if errors.Is(err, media.ErrMetadataChanged) || errors.Is(err, media.ErrPublicationDeleted) {
		reply := mediaReply(nil, err)
		if len(values(q.Get("assetSavedFrames"))) > 0 {
			reply.Set("result", h.frameToolResult(q, false))
		}
		return h.retainToolReply(ctx, q, reply)
	}
	return h.waitRequestTool(ctx, q, mediaReply(nil, err))
}

func (h *Handler) assetToolStep(ctx context.Context, q *j.Object) *j.Object {
	if err := h.observeMedia(q.Get("media")); err != nil {
		return h.assetToolFailure(ctx, q, err)
	}
	args := objectValue(q.Get("args"))
	name := stringValue(q.Get("op"))
	if q.Get("stage") == "asset-prepare" {
		if name == "media_stitch_videos" || name == "media_extract_frames" {
			return h.prepareMediaCodec(ctx, q)
		}
		if name == "media_update" {
			id, err := h.toolString(args, "id", true)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			patch := j.New()
			for _, field := range []string{"description", "people", "tags"} {
				if args.Has(field) {
					patch.Set(field, args.Get(field))
				}
			}
			valid, err := media.ValidateUpdate(plainMedia(patch))
			if err != nil {
				return h.retainToolReply(ctx, q, mediaReply(nil, err))
			}
			if strings.HasPrefix(id, "breathing:") {
				q.Del("stage")
				q.Set("effect", j.New("kind", "media-preset-update", "id", strings.TrimPrefix(id, "breathing:"), "patch", orderedMedia(valid)))
				return h.retainToolReply(ctx, q, j.New("next", q))
			}
			value, err := h.assetCall(ctx, q, "visible", media.Record{"id": id, "observed": true})
			if err != nil {
				return h.assetToolFailure(ctx, q, err)
			}
			rows := values(orderedMedia(value))
			if len(rows) == 0 {
				return h.retainToolReply(ctx, q, assetUpdateResult(id, nil))
			}
			before := objectValue(rows[0])
			q.Merge(j.New("stage", "asset-update", "assetUpdate", j.New("id", id, "value", orderedMedia(valid), "before", before.Get("record"), "beforeOwner", before.Get("owner"))))
			return h.retainToolReply(ctx, q, j.New("next", q))
		}
		if name == "view_image" {
			path, err := h.toolString(args, "path", false)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			id, err := h.toolString(args, "asset_id", false)
			if err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			if (path != "") == (id != "") {
				return h.retainToolReply(ctx, q, j.New("error", "view_image requires exactly one of path or asset_id"))
			}
			if id != "" {
				value, err := h.assetCall(ctx, q, "asset", media.Record{"id": id, "observed": true})
				if err != nil {
					return h.assetToolFailure(ctx, q, err)
				}
				if value == nil {
					return h.retainToolReply(ctx, q, j.New("error", "Image asset not found"))
				}
				q.Merge(j.New("stage", "asset-result", "assetResult", orderedMedia(value)))
				return h.retainToolReply(ctx, q, j.New("next", q))
			}
		}
		plan, err := h.prepareAssetImport(q)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		if name != "save_media" {
			options := objectValue(plan.Get("options"))
			user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
			source := plan.Get("path")
			if plan.Get("dataURL") == true {
				source = nil
			}
			reused, err := h.assetCall(ctx, q, "find-reusable", media.Record{"directory": filepath.Join(h.root, "users", user, "assets"), "hash": plan.Get("hash"), "size": plan.Get("size"), "mimeType": options.Get("mimeType"), "sourcePath": source, "now": q.Get("now")})
			if err != nil {
				return h.assetToolFailure(ctx, q, err)
			}
			if row, _ := reused.(media.Record); row != nil {
				options.Set("id", row["id"])
			}
		}
		q.Merge(j.New("stage", "asset-publish", "assetImport", plan))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	if q.Get("stage") == "asset-update" {
		fields, _ := plainMedia(q.Get("assetUpdate")).(media.Record)
		value, err := h.assetCall(context.WithoutCancel(ctx), q, "asset-update", fields)
		if err != nil {
			return h.assetToolFailure(ctx, q, err)
		}
		if value != nil {
			q.Set("settling", true)
		}
		q.Merge(j.New("stage", "asset-result", "assetResult", orderedMedia(value)))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	if q.Get("stage") == "asset-publish" {
		return h.publishAssetImport(context.WithoutCancel(ctx), q)
	}
	if strings.HasPrefix(stringValue(q.Get("stage")), "asset-codec-") {
		return h.mediaCodecStep(ctx, q)
	}
	return h.finishAssetTool(ctx, q)
}

func (h *Handler) prepareAssetImport(q *j.Object) (*j.Object, error) {
	args, data := objectValue(q.Get("args")), objectValue(q.Get("context"))
	name := stringValue(q.Get("op"))
	source, err := h.toolString(args, "path", name == "save_media")
	if err != nil {
		return nil, err
	}
	filename, mime := "", ""
	plan := j.New("path", source)
	provenance := j.New("tool", name, "session_id", data.Get("sessionId"), "parameters", j.New("path", args.Get("path")))
	if name != "view_image" {
		provenance.Set("job_id", data.Get("parentJobId"))
	}
	if name == "attach_image" {
		dataURL, err := h.toolString(args, "data_url", false)
		if err != nil {
			return nil, err
		}
		fallback := "image"
		if parts := strings.Split(source, "/"); parts[len(parts)-1] != "" {
			fallback = parts[len(parts)-1]
		}
		filename, err = h.toolStringOr(args, "filename", fallback)
		if err != nil {
			return nil, err
		}
		mime = imageFilenameMIME(filename)
		if mime == "" {
			mime = "image/png"
		}
		plan.Set("dataURL", j.Trim(dataURL) != "")
		if j.Trim(dataURL) == "" && source == "" {
			message, err := h.llmString("tool_errors.image.attach_source_required", nil)
			if err != nil {
				return nil, err
			}
			return nil, errors.New(message)
		}
	} else {
		if name == "save_media" {
			value := any(filepath.Base(source))
			if args.Has("filename") {
				value = args.Get("filename")
			}
			filename, err = media.Filename(value)
			if err != nil {
				return nil, err
			}
			mime = workspace.MimeType(source)
		}
		info, err := storage.Stat(source)
		if err != nil {
			return nil, mediaSourceError(err, source, "stat")
		}
		if name == "view_image" {
			if !info.Mode().IsRegular() || info.Size() > 32*1024*1024 {
				return nil, errors.New("Image must be a file at most 32 MiB")
			}
			parts := strings.Split(source, "/")
			filename = parts[len(parts)-1]
		} else if !info.Mode().IsRegular() {
			return nil, errors.New("Media source must be a regular file")
		}
	}
	if name != "save_media" {
		bytes, err := h.assetImageBytes(q, plan)
		if err != nil {
			return nil, err
		}
		if name == "view_image" {
			mime, _ = media.Sniff(bytes).(string)
			if !slices.Contains([]string{"image/png", "image/jpeg", "image/webp"}, mime) {
				return nil, errors.New("view_image supports PNG, JPEG, and WebP")
			}
		} else if plan.Get("dataURL") == true {
			match := imageDataURL.FindStringSubmatch(stringValue(args.Get("data_url")))
			mime = match[1]
		} else if hint := imageFilenameMIME(source); hint != "" {
			mime = hint
		}
		plan.Set("hash", fmt.Sprintf("%x", sha256.Sum256(bytes)))
		plan.Set("size", len(bytes))
	}
	options := j.New("id", uuid(), "filename", filename, "mimeType", mime, "source", "tool", "provenance", provenance, "recover", true)
	if name == "save_media" {
		options.Set("stream", true)
	} else {
		options.Set("buffer", true)
	}
	plan.Set("options", options)
	return plan, nil
}

func (h *Handler) assetImageBytes(q, plan *j.Object) ([]byte, error) {
	args := objectValue(q.Get("args"))
	if plan.Get("dataURL") == true {
		match := imageDataURL.FindStringSubmatch(stringValue(args.Get("data_url")))
		if match == nil {
			text, err := h.llmString("tool_errors.image.data_url_base64", nil)
			if err != nil {
				return nil, err
			}
			return nil, errors.New(text)
		}
		return j.DecodeBase64(match[2]), nil
	}
	path := stringValue(plan.Get("path"))
	file, _, err := storage.OpenReadFile(path)
	if err != nil {
		return nil, mediaSourceError(err, path, "open")
	}
	defer file.Close()
	bytes, err := io.ReadAll(file)
	return bytes, mediaSourceError(err, path, "read")
}

func (h *Handler) publishAssetImport(ctx context.Context, q *j.Object) *j.Object {
	plan := objectValue(q.Get("assetImport"))
	options := objectValue(plan.Get("options"))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	directory := filepath.Join(h.root, "users", user, "assets")
	existing, err := h.assetCall(ctx, q, "publication-record", media.Record{"id": options.Get("id"), "directory": directory})
	if err != nil {
		return h.assetToolFailure(ctx, q, err)
	}
	var asset any
	if row, _ := existing.(media.Record); row != nil {
		asset = media.AssetFromRecord(row, false)
	} else if q.Get("op") == "save_media" {
		path := stringValue(plan.Get("path"))
		file, _, err := storage.OpenReadFile(path)
		if err != nil {
			return h.assetToolFailure(ctx, q, err)
		}
		defer file.Close()
		opts, _ := plainMedia(options).(media.Record)
		row, err := h.publishMedia(ctx, directory, file, opts, q.Get("now").(float64))
		q.Set("media", h.mediaCheckpoint())
		if err != nil {
			return h.assetToolFailure(ctx, q, err)
		}
		q.Set("settling", true)
		asset = media.AssetFromRecord(row, false)
	} else {
		bytes, err := h.assetImageBytes(q, plan)
		if err != nil {
			return h.assetToolFailure(ctx, q, err)
		}
		if fmt.Sprintf("%x", sha256.Sum256(bytes)) != plan.Get("hash") {
			return h.assetToolFailure(ctx, q, errors.New("Image source changed while publication was pending; restore its original bytes before resuming"))
		}
		opts, _ := plainMedia(options).(media.Record)
		source := plan.Get("path")
		if plan.Get("dataURL") == true {
			source = nil
		}
		value, err := h.assetCall(ctx, q, "reuse-asset", media.Record{"directory": directory, "data": base64.StdEncoding.EncodeToString(bytes), "sourcePath": source, "options": opts, "now": q.Get("now")})
		if err != nil {
			return h.assetToolFailure(ctx, q, err)
		}
		q.Set("settling", true)
		asset = value
	}
	q.Merge(j.New("stage", "asset-result", "assetResult", orderedMedia(asset)))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func assetUpdateResult(id string, asset *j.Object) *j.Object {
	if asset == nil {
		return j.New("result", j.New("ok", false, "text", fmt.Sprintf("Media '%s' not found.", id), "data", j.New("id", id)))
	}
	data := j.New("id", asset.Get("id"), "description", asset.Get("description"), "people", asset.Get("people"), "tags", asset.Get("tags"))
	if data.Get("description") == nil {
		data.Set("description", "")
	}
	for _, field := range []string{"people", "tags"} {
		if data.Get(field) == nil {
			data.Set(field, []any{})
		}
	}
	return j.New("result", j.New("ok", true, "text", "Updated metadata for "+j.String(asset.Get("filename"))+".", "data", data))
}

func (h *Handler) finishAssetTool(ctx context.Context, q *j.Object) *j.Object {
	asset := objectValue(q.Get("assetResult"))
	args := objectValue(q.Get("args"))
	switch q.Get("op") {
	case "media_update":
		return h.retainToolReply(ctx, q, assetUpdateResult(stringValue(args.Get("id")), asset))
	case "view_image":
		if !slices.Contains([]string{"image/png", "image/jpeg", "image/webp"}, stringValue(asset.Get("mimeType"))) {
			return h.retainToolReply(ctx, q, j.New("error", "view_image supports PNG, JPEG, and WebP"))
		}
		return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Image pixels loaded for visual inspection: %s (asset_id: %s).", stringValue(asset.Get("filename")), stringValue(asset.Get("id"))), "attachments", []any{j.New("assetId", asset.Get("id"), "alt", asset.Get("filename"))})))
	case "attach_image":
		label, err := h.toolStringOr(args, "alt", stringValue(asset.Get("filename")))
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		text, err := h.llmString("tool_results.image.attached", map[string]any{"alt": label, "url": asset.Get("url"), "asset_id": asset.Get("id")})
		if err != nil {
			return h.waitRequestTool(ctx, q, fileReply(nil, err))
		}
		attachment := j.New("assetId", asset.Get("id"), "alt", label)
		if args.Has("filename") {
			attachment.Set("filename", objectValue(objectValue(q.Get("assetImport")).Get("options")).Get("filename"))
		}
		return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", text, "attachments", []any{attachment})))
	default:
		result := j.New("ok", true, "text", fmt.Sprintf("Saved [%s](%s) to the media library (asset_id: %s).", stringValue(asset.Get("filename")), stringValue(asset.Get("url")), stringValue(asset.Get("id"))), "data", asset, "artifacts", []any{j.New("type", asset.Get("mimeType"), "id", asset.Get("id"), "url", asset.Get("url"))})
		if strings.HasPrefix(stringValue(asset.Get("mimeType")), "image/") {
			result.Set("attachments", []any{j.New("assetId", asset.Get("id"), "alt", asset.Get("filename"))})
		}
		return h.retainToolReply(ctx, q, j.New("result", result))
	}
}
