package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

type modelMediaURL struct{ key, url string }

// Visibility is checked on every read, including cache hits. The cache is only
// immutable model bytes; deletion/authorization remain with the media owner.
func (h *Handler) assetDataURL(ctx context.Context, user string, scope media.Record) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := h.media.Prepare(scope); err != nil {
		return "", err
	}
	id := stringValue(scope["id"])
	source, err := h.media.OpenSource(scope, id)
	if err != nil {
		return "", err
	}
	if source == nil {
		return "", &media.AssetNotFoundError{ID: id}
	}
	defer source.Close()
	key := string(j.Encode([]any{scope["directory"], scope["sharedDirectory"], scope["owner"], id, source.Record["sha256"]}))
	h.modelMediaMu.Lock()
	for index, cached := range h.modelMedia {
		if cached.key == key {
			h.modelMedia = append(append(h.modelMedia[:index], h.modelMedia[index+1:]...), cached)
			h.modelMediaMu.Unlock()
			return cached.url, nil
		}
	}
	h.modelMediaMu.Unlock()
	prefix := make([]byte, 64)
	count, err := source.File.ReadAt(prefix, 0)
	if err != nil && err != io.EOF {
		return "", err
	}
	mime := stringValue(media.Sniff(prefix[:count]))
	if mime == "" {
		mime = stringValue(source.Record["mimeType"])
	}
	convert, err := h.media.Run(media.Record{"op": "model-image-conversion", "mimeType": mime})
	if err != nil {
		return "", err
	}
	url := ""
	if convert == true {
		// Existing Node host keeps codec admission/cancellation until M3.4.
		// It calls back into this SAME media owner, never a second catalogue.
		if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
			return "", err
		}
		q := media.Record{}
		for name, value := range scope {
			q[name] = value
		}
		q["op"] = "image-data-url"
		value, err := h.callback(ctx, "mediaProcessing", user, orderedMedia(q))
		if err != nil {
			return "", err
		}
		reply := objectValue(value)
		if reply.Get("error") != nil {
			if reply.Get("code") == "UNSUPPORTED_IMAGE_FORMAT" {
				return "", media.NewUnsupportedImageFormatError(stringValue(reply.Get("error")))
			}
			if reply.Get("errno") == float64(-2) || reply.Get("code") == "ASSET_NOT_FOUND" || reply.Get("code") == "ENOENT" {
				return "", fmt.Errorf("%s: %w", stringValue(reply.Get("error")), os.ErrNotExist)
			}
			return "", errors.New(stringValue(reply.Get("error")))
		}
		url = stringValue(reply.Get("result"))
		if !strings.HasPrefix(url, "data:") {
			return "", errors.New("Media conversion returned no model image")
		}
	} else {
		data, err := io.ReadAll(source.File)
		if err != nil {
			return "", err
		}
		url = "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data)
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	h.modelMediaMu.Lock()
	// Concurrent readers may have filled the same entry while decoding.
	for index, cached := range h.modelMedia {
		if cached.key == key {
			h.modelMedia = append(h.modelMedia[:index], h.modelMedia[index+1:]...)
			break
		}
	}
	if len(h.modelMedia) >= 64 {
		h.modelMedia = h.modelMedia[1:]
	}
	h.modelMedia = append(h.modelMedia, modelMediaURL{key, url})
	h.modelMediaMu.Unlock()
	return url, nil
}
