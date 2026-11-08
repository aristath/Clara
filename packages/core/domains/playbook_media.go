package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (a *playbookActions) mediaSource(ctx context.Context, method string, value any) (any, error) {
	h := a.p.x.handler
	permission, field := "edit_image", "input_path"
	if method == "videoSource" {
		permission, field = "generate_video", "start_frame"
	}
	if _, err := a.exposure(ctx).policy("authorize", j.New("name", permission)); err != nil {
		return nil, err
	}
	input, err := h.toolString(j.New(field, value), field, true)
	if err != nil {
		return nil, err
	}
	expanded := h.privateDomainCall(ctx, j.New("domain", "paths", "op", "expandPath", "user", a.p.user, "value", input))
	if expanded.Has("error") {
		return toolInvocationResult(expanded)
	}
	path := stringValue(expanded.Get("result"))
	if method == "videoSource" {
		value, err := h.mediaRun(ctx, a.p.user, "visible", nil)
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		for _, visible := range value.([]media.VisibleRecord) {
			record := wireObject(visible.Record)
			directory := filepath.Join(h.root, "users", visible.Owner, "assets")
			matches := record.Get("id") == input
			if filepath.IsAbs(path) {
				matches = filepath.Join(directory, stringValue(record.Get("storageKey"))) == path
			}
			if !matches || !strings.HasPrefix(stringValue(record.Get("mimeType")), "image/") {
				continue
			}
			provenance := objectValue(record.Get("provenance"))
			parameters := objectValue(provenance.Get("parameters"))
			styles := parameters.Get("styles")
			if styles == nil {
				styles = []any{}
				if truthy(parameters.Get("style")) {
					styles = []any{parameters.Get("style")}
				}
			}
			result := j.New("asset_id", record.Get("id"), "styles", styles)
			if provenance.Has("tool") {
				result.Set("tool", provenance.Get("tool"))
			}
			return result, nil
		}
		return nil, nil
	}
	if media.SafeName(input) {
		value, err := h.mediaRun(ctx, a.p.user, "asset-path", media.Record{"id": input})
		if err != nil {
			return nil, conversations.JobStorageUnavailable(err.Error())
		}
		if value != nil {
			path = stringValue(value)
		}
	}
	if !filepath.IsAbs(path) {
		path = filepath.Join(h.appRoot, path)
	}
	info, err := storage.Stat(path)
	if err != nil {
		return nil, mediaSourceError(err, path, "stat")
	}
	if !info.Mode().IsRegular() || info.Size() > 32*1024*1024 {
		return nil, errors.New("Source must be an image file at most 32 MiB")
	}
	data, err := storage.ReadFile(path)
	if err != nil {
		return nil, mediaSourceError(err, path, "open")
	}
	mime := stringValue(media.Sniff(data))
	if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" {
		return nil, errors.New("Source image must be PNG, JPEG, or WebP")
	}
	dimensions := wireObject(media.Dimensions(data, mime))
	if !truthy(dimensions.Get("width")) || !truthy(dimensions.Get("height")) {
		return nil, errors.New("Cannot read source image dimensions")
	}
	return j.New("path", path, "width", dimensions.Get("width"), "height", dimensions.Get("height"), "sha256", fmt.Sprintf("%x", sha256.Sum256(data))), nil
}
