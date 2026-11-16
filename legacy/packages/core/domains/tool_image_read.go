package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	chatcontext "github.com/aristath/go-chat-context"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"os"
	"path/filepath"
)

const imageReadLimit = 32 * 1024 * 1024

func imageReadObservation(data []byte, label string) (*j.Object, error) {
	if len(data) > imageReadLimit {
		return nil, errors.New("Image must be at most 32 MiB")
	}
	mime := stringValue(media.Sniff(data))
	if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" {
		return nil, errors.New("Image inspection supports PNG, JPEG, and WebP")
	}
	return j.New("role", "user", "name", "clara_image", "content", []any{
		j.New("type", "text", "text", chatcontext.RuntimeJSON(j.New("label", label))),
		j.New("type", "image_url", "image_url", j.New("url", "data:"+mime+";base64,"+base64.StdEncoding.EncodeToString(data))),
	}), nil
}
func (h *Handler) viewImageWithoutImport(ctx context.Context, q *j.Object) *j.Object {
	args := objectValue(q.Get("args"))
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
	label := filepath.Base(path)
	if id != "" {
		value, err := h.assetCall(ctx, q, "asset-file", media.Record{"id": id, "observed": true})
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		file := objectValue(orderedMedia(value))
		if file.Get("asset") == nil {
			return h.retainToolReply(ctx, q, j.New("error", "Image asset not found"))
		}
		mime := stringValue(objectValue(file.Get("asset")).Get("mimeType"))
		if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" {
			return h.retainToolReply(ctx, q, j.New("error", "view_image supports PNG, JPEG, and WebP"))
		}
		label = stringValue(objectValue(file.Get("asset")).Get("filename"))
		source, err := h.media.OpenSource(ctx, h.mediaScope(stringValue(objectValue(q.Get("toolInvocation")).Get("user"))), id)
		if err != nil {
			return h.retainToolReply(ctx, q, fileReply(nil, err))
		}
		if source == nil {
			return h.retainToolReply(ctx, q, j.New("error", "Image asset not found"))
		}
		// Keep the authorized source open while reading it; no library import.
		return h.inspectOpenedImage(ctx, q, source.File, func() { source.Close() }, label)
	}
	info, err := storage.Stat(path)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, mediaSourceError(err, path, "stat")))
	}
	if !info.Mode().IsRegular() || info.Size() > imageReadLimit {
		return h.retainToolReply(ctx, q, j.New("error", "Image must be a file at most 32 MiB"))
	}
	file, info, err := storage.OpenReadFile(path)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, mediaSourceError(err, path, "open")))
	}
	return h.inspectOpenedImage(ctx, q, file, func() { file.Close() }, label)
}

func (h *Handler) inspectOpenedImage(ctx context.Context, q *j.Object, file *os.File, closeSource func(), label string) *j.Object {
	defer closeSource()
	info, err := file.Stat()
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	if !info.Mode().IsRegular() || info.Size() > imageReadLimit {
		return h.retainToolReply(ctx, q, j.New("error", "Image must be a file at most 32 MiB"))
	}
	data, err := io.ReadAll(io.LimitReader(file, imageReadLimit+1))
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	observation, err := imageReadObservation(data, label)
	if err != nil {
		return h.retainToolReply(ctx, q, fileReply(nil, err))
	}
	return h.retainToolReply(ctx, q, j.New("result", j.New("ok", true, "text", fmt.Sprintf("Image pixels loaded for visual inspection: %s.", label), "observations", []any{observation})))
}
