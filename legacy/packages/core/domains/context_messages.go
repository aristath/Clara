package domains

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

type contextMedia struct {
	url, path   string
	unavailable bool
}

// projectContextMessage owns notes, ordering and materialization. Planning uses
// only the supplied source and templates: it never resolves media or workspaces.
func (h *Handler) projectContextMessage(ctx context.Context, user string, input *j.Object) (*j.Object, error) {
	input = normalizeContextMessage(input)
	message := objectValue(input.Get("message"))
	planning := input.Get("planning") == true
	parts := values(objectValue(message.Get("content")).Get("parts"))
	if input.Get("toolMedia") == true {
		selected := []any{}
		for _, entry := range values(input.Get("parts")) {
			part := objectValue(entry)
			q := h.mediaScope(user)
			q["op"], q["id"] = "asset", part.Get("assetId")
			if err := h.media.Prepare(q); err != nil {
				return nil, err
			}
			asset, err := h.media.Run(q)
			if err != nil {
				return nil, err
			}
			mime := stringValue(objectValue(orderedMedia(asset)).Get("mimeType"))
			if strings.HasPrefix(mime, "image/") || media.TemporalVisual(mime) {
				kind := "image"
				if media.TemporalVisual(mime) {
					kind = "video"
				}
				selected = append(selected, part.Copy().Merge(j.New("type", kind)))
			}
		}
		projection := chatcontext.ProjectMessages(j.New("toolMedia", true, "parts", selected))
		if err := h.resolveContextMedia(ctx, user, projection, nil, nil); err != nil {
			return nil, err
		}
		return projection, nil
	}
	resolved := make([]contextMedia, len(parts))
	videos := []string{}
	if !planning && message.Get("role") == "user" {
		for _, entry := range parts {
			part := objectValue(entry)
			if part.Get("type") == "external_context" {
				if video := h.contextVideoURL(user, part); video != "" {
					videos = append(videos, video)
				}
			}
		}
		for index, entry := range parts {
			part := objectValue(entry)
			if part.Get("type") != "image" && part.Get("type") != "video" {
				continue
			}
			q := h.mediaScope(user)
			q["id"], q["op"] = part.Get("assetId"), "asset-path"
			if err := h.media.Prepare(q); err != nil {
				return nil, err
			}
			path, err := h.media.Run(q)
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
			if path == nil || err != nil {
				resolved[index].unavailable = true
				continue
			}
			data, err := h.assetDataURL(ctx, user, q)
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					return nil, err
				}
				resolved[index].unavailable = true
				continue
			}
			resolved[index] = contextMedia{url: data, path: stringValue(path)}
		}
	}
	projection, err := h.contextMessageProjection(input, resolved, videos)
	if err != nil {
		return nil, err
	}
	if !planning {
		if err := h.resolveContextMedia(ctx, user, projection, resolved, videos); err != nil {
			return nil, err
		}
	}
	return projection, nil
}

func normalizeContextMessage(input *j.Object) *j.Object {
	message := objectValue(input.Get("message"))
	_, sourceText := message.Get("content").(string)
	return input.Copy().Merge(j.New("message", message.Copy().Merge(j.New("content", conversations.NormalizeContent(message.Get("content")))), "sourceText", sourceText))
}

// Compose from source/provider facts. These facts never grant media access;
// the application owner resolves actual bytes after selection.
func (h *Handler) contextMessageProjection(input *j.Object, resolved []contextMedia, videos []string) (*j.Object, error) {
	message, options := objectValue(input.Get("message")), objectValue(input.Get("options"))
	planning := input.Get("planning") == true
	parts := values(objectValue(message.Get("content")).Get("parts"))
	formats := objectValue(input.Get("formats"))
	if !input.Has("formats") {
		template, err := chatcontext.LoadContextTemplate(h.root, h.appRoot, "chat")
		if err != nil {
			return nil, err
		}
		formats = template.Formats()
	}
	format := func(name string, data any) string {
		return chatcontext.FormatContext(formats, name, j.New("DATA", data))
	}

	projectedParts, contexts, imageNotes := []any{}, []any{}, []string{}
	available, unavailable := j.New(), j.New()
	speech := ""
	for index, entry := range parts {
		part := objectValue(entry)
		switch part.Get("type") {
		case "external_context":
			context := j.New()
			for _, key := range []string{"source", "label", "uri", "mimeType", "sizeBytes", "text", "capturedAt"} {
				if part.Has(key) {
					context.Set(key, part.Get(key))
				}
			}
			contexts = append(contexts, context)
			presentation := j.New("type", "external_context")
			for _, key := range []string{"label", "uri", "mimeType"} {
				if part.Has(key) {
					presentation.Set(key, part.Get(key))
				}
			}
			part = presentation
		case "tool_result":
			if length := len(j.CodeUnits(stringValue(part.Get("result")))); length > 64*1024 {
				part = part.Copy().Merge(j.New("contextResult", chatcontext.BoundedResult(stringValue(part.Get("result")), part.Get("resultId"), 64*1024)))
			}
		case "text":
			if part.Get("source") == "speech" {
				speech = format("FORMAT_SPEECH_INPUT", nil)
			}
		case "image", "video":
			if !planning && message.Get("role") == "user" {
				current, key := resolved[index], strconv.Itoa(index)
				if current.unavailable {
					unavailable.Set(key, format("FORMAT_UNAVAILABLE_ASSET", chatcontext.RuntimeJSON(j.New("filename", part.Get("filename"), "asset_id", part.Get("assetId")))))
				}
				available.Set(key, current.url != "" && (part.Get("type") == "video" || current.path != ""))
				if part.Get("type") == "image" && current.url != "" && current.path != "" {
					url := part.Get("url")
					if url == nil {
						url = "/api/assets/" + stringValue(part.Get("assetId"))
					}
					imageNotes = append(imageNotes, format("FORMAT_IMAGE_NOTE_ITEM", chatcontext.RuntimeJSON(j.New("filename", part.Get("filename"), "asset_id", part.Get("assetId"), "local_path", current.path, "url", url))))
				}
			}
		}
		projectedParts = append(projectedParts, part)
	}
	contextNote, imageNote := "", ""
	if len(contexts) > 0 {
		contextNote = format("FORMAT_EXTERNAL_CONTEXT", chatcontext.RuntimeJSON(contexts))
	}
	if len(imageNotes) > 0 {
		imageNote = format("FORMAT_ATTACHED_IMAGES", strings.Join(imageNotes, "\n"))
	}
	var reference *j.Object
	if truthy(options.Get("sessionId")) && j.SafeInteger(message.Get("id")) && contextNumber(message.Get("id")) > 0 {
		reference = j.New("sessionId", options.Get("sessionId"), "messageId", message.Get("id"))
		if message.Has("created_at") {
			reference.Set("createdAt", message.Get("created_at"))
		}
		reference.Set("compacted", input.Get("compacted") == true)
	}
	indices := []any{}
	for index := range videos {
		indices = append(indices, float64(index))
	}
	q := j.New("role", message.Get("role"), "parts", projectedParts, "sourceText", input.Get("sourceText"), "segments", input.Get("segments"), "reference", reference, "planning", planning, "supportsTools", input.Get("supportsTools"), "preserveReasoning", options.Get("preserveReasoning"), "runtimeInput", options.Get("runtimeInput"), "available", available, "nativeVideos", indices, "notes", j.New("speech", speech, "context", contextNote, "unavailable", unavailable, "images", imageNote, "inspect", format("FORMAT_INSPECT_IMAGE", nil), "imagePlaceholder", format("FORMAT_IMAGE_PLACEHOLDER", nil)))
	projection := chatcontext.ProjectMessages(q)

	projection.Set("reference", reference)
	return projection, nil
}

// Only native-generated slots can resolve assets. Participant text is never
// interpreted as a media identifier or authorized workspace path.
func (h *Handler) resolveContextMedia(ctx context.Context, user string, projection *j.Object, resolved []contextMedia, videos []string) error {
	return hydrateContextMedia(ctx, projection, resolved, videos, func(id string) (string, error) {
		q := h.mediaScope(user)
		q["id"] = id
		return h.assetDataURL(ctx, user, q)
	})
}

func hydrateContextMedia(ctx context.Context, projection *j.Object, resolved []contextMedia, videos []string, assetURL func(string) (string, error)) error {
	for _, entry := range values(projection.Get("media")) {
		slot := objectValue(entry)
		message := objectValue(values(projection.Get("messages"))[int(contextNumber(slot.Get("message")))])
		parts := values(message.Get("content"))
		index := int(contextNumber(slot.Get("part")))
		part := objectValue(parts[index])
		url := ""
		if slot.Has("index") {
			url = resolved[int(contextNumber(slot.Get("index")))].url
		} else if slot.Has("external") {
			url = videos[int(contextNumber(slot.Get("external")))]
		} else {
			var err error
			url, err = assetURL(stringValue(slot.Get("assetId")))
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					return err
				}
				parts[index] = j.New("type", "text", "text", fmt.Sprintf("Tool media %s is no longer available.", stringValue(slot.Get("assetId"))))
				continue
			}
		}
		if part.Get("type") == "video_url" {
			objectValue(part.Get("video_url")).Set("url", url)
		} else if part.Get("type") == "image_url" {
			objectValue(part.Get("image_url")).Set("url", url)
		}
	}
	return ctx.Err()
}

func (h *Handler) contextVideoURL(user string, part *j.Object) string {
	path := stringValue(part.Get("uri"))
	if !strings.HasPrefix(path, "@/") {
		return ""
	}
	file, err := workspace.Run(workspace.Request{Op: "inspect", Root: h.root, UserID: user, Path: path})
	if err != nil {
		return ""
	}
	record := objectValue(orderedMedia(file))
	if !media.TemporalVisual(stringValue(record.Get("mimeType"))) {
		return ""
	}
	data, err := storage.ReadFile(filepath.Join(h.appRoot, "data/runtime.json"))
	if err != nil {
		return ""
	}
	config, err := j.Decode(data)
	if err != nil {
		return ""
	}
	base := strings.TrimSuffix(stringValue(objectValue(objectValue(config).Get("server")).Get("internalMediaBaseUrl")), "/")
	return base + "/api/chat/media?path=" + component(stringValue(record.Get("path"))) + "&user=" + component(user)
}

func component(value string) string {
	encoded := url.QueryEscape(j.UTF8(value))
	encoded = strings.ReplaceAll(encoded, "+", "%20")
	for key, value := range map[string]string{"%21": "!", "%27": "'", "%28": "(", "%29": ")", "%2A": "*"} {
		encoded = strings.ReplaceAll(encoded, key, value)
	}
	return encoded
}
