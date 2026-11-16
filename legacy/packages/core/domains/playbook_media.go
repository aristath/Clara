package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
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
	if method == "imageSource" {
		info, _, err := h.imageSource(ctx, a.p.user, input)
		return info, err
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
	return nil, nil
}

func (h *Handler) imageSource(ctx context.Context, user, input string) (*j.Object, []byte, error) {
	expanded := h.privateDomainCall(ctx, j.New("domain", "paths", "op", "expandPath", "user", user, "value", input))
	if expanded.Has("error") {
		_, err := toolInvocationResult(expanded)
		return nil, nil, err
	}
	path := stringValue(expanded.Get("result"))
	var file *os.File
	if media.SafeName(input) {
		source, err := h.media.OpenSource(ctx, h.mediaScope(user), input)
		if err != nil {
			if ctx.Err() != nil {
				return nil, nil, context.Cause(ctx)
			}
			return nil, nil, conversations.JobStorageUnavailable(err.Error())
		}
		if source != nil {
			defer source.Close()
			file, path = source.File, source.Name
		}
	}
	if file == nil {
		if !filepath.IsAbs(path) {
			path = filepath.Join(h.appRoot, path)
		}
		var err error
		file, _, err = storage.OpenReadFile(path)
		if err != nil {
			return nil, nil, mediaSourceError(err, path, "stat")
		}
		defer file.Close()
	}
	info, err := file.Stat()
	if err != nil {
		return nil, nil, mediaSourceError(err, path, "stat")
	}
	if !info.Mode().IsRegular() || info.Size() > 32*1024*1024 {
		return nil, nil, errors.New("Source must be an image file at most 32 MiB")
	}
	data, err := io.ReadAll(io.LimitReader(file, 32*1024*1024+1))
	if err != nil {
		return nil, nil, mediaSourceError(err, path, "open")
	}
	if len(data) > 32*1024*1024 {
		return nil, nil, errors.New("Source must be an image file at most 32 MiB")
	}
	mime := stringValue(media.Sniff(data))
	if mime != "image/png" && mime != "image/jpeg" && mime != "image/webp" {
		return nil, nil, errors.New("Source image must be PNG, JPEG, or WebP")
	}
	dimensions := wireObject(media.Dimensions(data, mime))
	if !truthy(dimensions.Get("width")) || !truthy(dimensions.Get("height")) {
		return nil, nil, errors.New("Cannot read source image dimensions")
	}
	return j.New("path", path, "width", dimensions.Get("width"), "height", dimensions.Get("height"), "sha256", fmt.Sprintf("%x", sha256.Sum256(data))), data, nil
}
