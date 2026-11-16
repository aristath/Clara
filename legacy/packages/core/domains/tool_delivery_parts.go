package domains

import (
	"context"
	"fmt"
	"slices"
	"strings"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Attachments use Core's existing media owner and its visibility/source guards.
// A missing asset defers the whole projection, leaving the accepted job intact.
func (h *Handler) toolDeliveryParts(ctx context.Context, user string, job, result, content *j.Object) ([]any, error) {
	text := fmt.Sprintf("Tool job %s.", job.Get("status"))
	if result != nil {
		var err error
		text, err = h.toolResultText(result)
		if err != nil {
			return nil, err
		}
	}
	parts := []any{j.New("type", "tool_result", "id", job.Get("callId"), "name", job.Get("name"), "result", text, "isError", job.Get("status") == "failed" || job.Get("status") == "unknown")}
	for _, value := range values(result.Get("attachments")) {
		ref := objectValue(value)
		duplicate := false
		for _, value := range values(content.Get("parts")) {
			part := objectValue(value)
			if conversations.ToolAttachmentMatches(part, ref) {
				duplicate = true
				break
			}
		}
		if duplicate {
			continue
		}
		part, err := h.toolAttachmentPart(ctx, user, ref)
		if err != nil {
			return nil, err
		}
		if part != nil {
			parts = append(parts, part)
		}
	}
	return parts, nil
}

// Foreground turns retain their accepted text even when an attachment cannot be
// resolved. Deferred delivery above instead keeps its whole publication pending.
func (h *Handler) foregroundToolAttachments(ctx context.Context, user string, refs []any) *j.Object {
	parts, notice := []any{}, ""
	for _, value := range refs {
		ref := objectValue(value)
		var part *j.Object
		if isToolSpeechSettings(ref.Get("speech")) {
			part = j.New("type", "audio", "assetId", ref.Get("assetId"), "filename", "Speech", "mimeType", speechRecipeMIME, "speech", ref.Get("speech"), "source", "tool")
			if ref.Has("transcript") {
				part.Set("transcript", ref.Get("transcript"))
			}
		} else {
			var err error
			part, err = h.toolAttachmentPart(ctx, user, ref)
			if err != nil || part == nil {
				id := "undefined"
				if ref.Has("assetId") {
					id = j.String(ref.Get("assetId"))
				}
				notice += "\nAttachment " + id + " was saved, but its chat attachment is unavailable. Do not generate a duplicate automatically."
				continue
			}
		}
		if !slices.ContainsFunc(parts, func(value any) bool { return objectValue(value).Get("assetId") == part.Get("assetId") }) {
			parts = append(parts, part)
		}
	}
	return j.New("parts", parts, "notice", notice)
}

// Both delivery paths resolve visibility and media metadata through this owner.
func (h *Handler) toolAttachmentPart(ctx context.Context, user string, ref *j.Object) (*j.Object, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	if _, err := h.sourceRoot(nil); err != nil {
		return nil, err
	}
	value, err := h.mediaRun(ctx, user, "asset", media.Record{"id": ref.Get("assetId")})
	if err != nil {
		return nil, err
	}
	if value == nil {
		return nil, fmt.Errorf("Saved asset %s is temporarily unavailable", ref.Get("assetId"))
	}
	asset := wireObject(value)
	mime, kind := stringValue(asset.Get("mimeType")), ""
	for _, family := range []string{"image", "video", "audio"} {
		if strings.HasPrefix(mime, family+"/") {
			kind = family
		}
	}
	if kind == "" {
		return nil, nil
	}
	part := j.New("type", kind, "assetId", asset.Get("id"), "mimeType", mime, "filename", asset.Get("filename"), "url", asset.Get("url"), "sizeBytes", asset.Get("sizeBytes"), "source", "tool")
	if ref.Get("filename") != nil {
		part.Set("filename", ref.Get("filename"))
	}
	if kind == "audio" {
		if ref.Has("transcript") {
			part.Set("transcript", ref.Get("transcript"))
		}
	} else {
		part.Set("width", asset.Get("width"))
		part.Set("height", asset.Get("height"))
		if ref.Has("alt") {
			part.Set("alt", ref.Get("alt"))
		}
	}
	return part, nil
}
