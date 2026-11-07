package domains

import (
	"context"
	"fmt"
	"slices"
	"strings"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) prepareMediaCodec(ctx context.Context, q *j.Object) *j.Object {
	args := objectValue(q.Get("args"))
	request := j.New()
	if q.Get("op") == "media_stitch_videos" {
		ids, ok := args.Get("ids").([]any)
		if !ok || len(ids) < 2 || slices.ContainsFunc(ids, func(id any) bool { text, ok := id.(string); return !ok || j.Trim(text) == "" }) {
			return h.retainToolReply(ctx, q, j.New("error", "ids must contain at least two video asset IDs in playback order"))
		}
		filename, err := h.toolString(args, "filename", false)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		if args.Get("filename") == nil {
			filename = "movie.mp4"
		}
		if _, err := media.Filename(filename); err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		if !strings.HasSuffix(strings.ToLower(filename), ".mp4") {
			return h.retainToolReply(ctx, q, j.New("error", "filename must be an MP4 filename without a path"))
		}
		audio, err := h.toolBoolean(args.Get("include_audio"), "include_audio")
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		request.Merge(j.New("op", "stitch-videos", "ids", ids, "includeAudio", audio != false, "filename", filename))
	} else {
		id, err := h.toolString(args, "id", true)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		frames, ok := args.Get("frames").([]any)
		if !args.Has("frames") {
			frames, ok = []any{"first", "last"}, true
		}
		distinct := map[any]bool{}
		valid := ok && len(frames) > 0 && len(frames) <= 3
		for _, frame := range frames {
			text, ok := frame.(string)
			if !ok || !slices.Contains([]string{"first", "middle", "last"}, text) || distinct[text] {
				valid = false
			}
			distinct[text] = true
		}
		if !valid {
			return h.retainToolReply(ctx, q, j.New("error", `frames must contain one to three distinct values: "first", "middle", "last"`))
		}
		q.Merge(j.New("assetFrames", frames, "assetSavedFrames", []any{}))
		request.Merge(j.New("op", "extract-frame", "id", id, "frame", frames[0]))
	}
	q.Del("stage")
	q.Set("effect", j.New("kind", "media-process", "request", request))
	return h.retainToolReply(ctx, q, j.New("next", q))
}

// Accepted codec output is mirrored before touching its catalogue or beginning
// another frame. Repairing publication can never repeat a confirmed codec.
func (h *Handler) assetEffectOutcome(ctx context.Context, q, effect, outcome *j.Object) *j.Object {
	if outcome.Get("error") != nil {
		reply := outcome.Copy()
		if len(values(q.Get("assetSavedFrames"))) > 0 {
			reply.Set("result", h.frameToolResult(q, false))
		}
		return h.retainToolReply(ctx, q, reply)
	}
	q.Del("effect")
	if effect.Get("kind") == "media-preset-update" {
		value, _ := plainMedia(outcome.Get("result")).(media.Record)
		var asset any
		if value != nil {
			asset = orderedMedia(media.PresetAsset(value))
		}
		q.Merge(j.New("stage", "asset-result", "assetResult", asset))
	} else {
		q.Merge(j.New("stage", "asset-codec-accepted", "assetCodecRaw", outcome.Get("result"), "assetCodecRequest", effect.Get("request")))
	}
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) mediaCodecStep(ctx context.Context, q *j.Object) *j.Object {
	if q.Get("stage") == "asset-codec-next" {
		saved, frames := values(q.Get("assetSavedFrames")), values(q.Get("assetFrames"))
		if len(saved) == len(frames) {
			return h.retainToolReply(ctx, q, j.New("result", h.frameToolResult(q, true)))
		}
		if ctx.Err() != nil {
			return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR", "result", h.frameToolResult(q, false)))
		}
		q.Del("stage")
		q.Set("effect", j.New("kind", "media-process", "request", j.New("op", "extract-frame", "id", objectValue(q.Get("args")).Get("id"), "frame", frames[len(saved)])))
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	request := objectValue(q.Get("assetCodecRequest"))
	raw := q.Get("assetCodecRaw")
	id := stringValue(raw)
	if request.Get("op") == "stitch-videos" {
		id = stringValue(objectValue(raw).Get("asset_id"))
	}
	value, err := h.assetCall(context.WithoutCancel(ctx), q, "asset-file", media.Record{"id": id, "observed": true})
	if err != nil {
		return h.assetToolFailure(ctx, q, err)
	}
	file := objectValue(orderedMedia(value))
	asset := objectValue(file.Get("asset"))
	if asset == nil || stringValue(file.Get("path")) == "" {
		return h.assetToolFailure(ctx, q, fmt.Errorf("Accepted codec asset '%s' is unavailable; restore its saved record before resuming", id))
	}
	if request.Get("op") == "stitch-videos" {
		data := objectValue(raw).Copy().Merge(j.New("url", asset.Get("url"), "path", file.Get("path")))
		return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Movie saved from %d clips in the requested order.", len(values(request.Get("ids")))), "data", data, "attachments", []any{j.New("assetId", id, "alt", request.Get("filename"))})))
	}
	entry := j.New("frame", request.Get("frame"), "asset_id", id, "url", asset.Get("url"), "path", file.Get("path"), "width", asset.Get("width"), "height", asset.Get("height"))
	q.Merge(j.New("stage", "asset-codec-next", "assetSavedFrames", append(values(q.Get("assetSavedFrames")), entry)))
	q.Del("assetCodecRaw")
	q.Del("assetCodecRequest")
	return h.retainToolReply(ctx, q, j.New("next", q))
}

func (h *Handler) frameToolResult(q *j.Object, ok bool) *j.Object {
	frames := values(q.Get("assetSavedFrames"))
	attachments := []any{}
	for _, v := range frames {
		frame := objectValue(v)
		attachments = append(attachments, j.New("assetId", frame.Get("asset_id"), "alt", stringValue(frame.Get("frame"))+" video frame"))
	}
	return j.New("ok", ok, "text", fmt.Sprintf("Extracted %d video frames. These are saved PNG images; reuse their asset IDs or inspect them with view_image.", len(frames)), "data", j.New("source_asset_id", objectValue(q.Get("args")).Get("id"), "frames", frames), "attachments", attachments)
}
