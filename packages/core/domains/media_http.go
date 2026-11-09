package domains

import (
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/encoding/unicode"
)

type localMediaKey struct{}

// Only the application authentication middleware supplies this peer fact.
func WithLocalMediaAccess(ctx context.Context, allowed bool) context.Context {
	return context.WithValue(ctx, localMediaKey{}, allowed)
}

func mediaPath(path string) bool {
	mediaItem := strings.TrimPrefix(path, "/api/media/")
	regeneration := strings.Contains(mediaItem, "/") && strings.HasSuffix(mediaItem, "/regenerate")
	return path == "/api/assets" || strings.HasPrefix(path, "/api/assets/") || path == "/api/media" || (strings.HasPrefix(path, "/api/media/") && !regeneration) || path == "/api/chat/media" || path == "/api/chat/attachments"
}

func (h *Handler) mediaScope(user string) media.Record {
	q := media.Record{"directory": filepath.Join(h.root, "users", user, "assets"), "owner": user, "now": float64(time.Now().UnixMilli())}
	if user == h.defaultUser && user != "clara" {
		q["sharedDirectory"] = filepath.Join(h.root, "users", "clara", "assets")
		q["sharedOwner"] = "clara"
	}
	return q
}

func (h *Handler) mediaRun(ctx context.Context, user, op string, fields media.Record) (any, error) {
	q := h.mediaScope(user)
	for key, value := range fields {
		q[key] = value
	}
	q["op"] = op
	if err := h.media.Prepare(q); err != nil {
		return nil, err
	}
	if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
		return nil, err
	}
	return h.media.Run(q)
}

func boundedQueryInteger(query url.Values, key string, fallback, minimum, maximum int) (int, error) {
	raw := query.Get(key)
	if j.Trim(raw) == "" {
		return fallback, nil
	}
	value, ok := j.Number(raw).(float64)
	if !ok || math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, failure{400, key + " must be a finite number"}
	}
	return int(math.Max(float64(minimum), math.Min(float64(maximum), math.Floor(value)))), nil
}

func mediaItemID(path, prefix string) (string, bool) {
	id, found := strings.CutPrefix(path, prefix)
	if !found || id == "" || strings.Contains(id, "/") {
		return "", false
	}
	if decoded, err := url.PathUnescape(id); err == nil && utf8.ValidString(decoded) {
		id = decoded
	}
	return id, true
}

var breathingID = regexp.MustCompile(`^breathing:[a-z0-9-]{1,100}\.wav$`)
var mediaTextPreview = regexp.MustCompile(`(?i)^(text/|application/(json|[^;]*\+json|xml|[^;]*\+xml))`)

// The final bool means a raw response has already been sent.
func (h *Handler) mediaHTTP(w http.ResponseWriter, r *http.Request, user string) (int, any, error, bool) {
	path, query := r.URL.Path, r.URL.Query()
	switch r.Method + " " + path {
	case "GET /api/chat/media":
		err := h.chatMedia(w, r, user)
		return 0, nil, err, err == nil
	case "GET /api/assets":
		limit, err := boundedQueryInteger(query, "limit", 100, 1, 200)
		if err != nil {
			return 0, nil, err, false
		}
		value, err := h.mediaRun(r.Context(), user, "asset-list", media.Record{"limit": limit})
		return 200, value, err, false
	case "GET /api/media":
		value, err := h.mediaLibraryHTTP(r, user)
		return 200, value, err, false
	case "POST /api/assets":
		value, err := h.assetUploadHTTP(r, user)
		return 201, value, err, false
	case "POST /api/chat/attachments":
		value, err := h.attachmentUploadHTTP(r, user)
		return 201, value, err, false
	}
	assets := strings.HasPrefix(path, "/api/assets/")
	prefix := "/api/media/"
	if assets {
		prefix = "/api/assets/"
	}
	id, found := mediaItemID(path, prefix)
	if !found {
		return 404, nil, failure{404, "Not found"}, false
	}
	missing := "Media not found"
	if assets {
		missing = "Asset not found"
	}
	if !assets && strings.HasPrefix(id, "breathing:") && !breathingID.MatchString(id) {
		return 0, nil, failure{404, missing}, false
	}
	route := r.Method + " /api/media/[id]"
	if assets {
		route = r.Method + " /api/assets/[id]"
	}
	switch route {
	case "PATCH /api/media/[id]":
		input, err := readBody(r)
		if err != nil {
			return 0, nil, err, false
		}
		patch, err := media.ValidateUpdate(plainMedia(input))
		if err != nil {
			return 0, nil, failure{400, err.Error()}, false
		}
		var value any
		if strings.HasPrefix(id, "breathing:") {
			value, err = h.mediaEffect(r.Context(), "mediaBreathing", user, j.New("op", "update", "id", id, "value", orderedMedia(patch)))
		} else {
			value, err = h.mediaRun(r.Context(), user, "asset-update", media.Record{"id": id, "value": patch})
		}
		if value == nil && err == nil {
			err = failure{404, missing}
		}
		return 200, value, err, false
	case "DELETE /api/media/[id]":
		var value any
		var err error
		if strings.HasPrefix(id, "breathing:") {
			value, err = h.mediaEffect(r.Context(), "mediaBreathing", user, j.New("op", "delete", "id", id))
		} else {
			value, err = h.deleteLibraryMedia(r.Context(), user, id, nil)
			if errors.Is(err, media.ErrInUse) {
				err = failure{409, err.Error()}
			}
		}
		if value != true && err == nil {
			err = failure{404, missing}
		}
		return 200, j.New("ok", true), err, false
	case "GET /api/media/[id]", "GET /api/assets/[id]":
	default:
		return 404, nil, failure{404, "Not found"}, false
	}
	var file media.Record
	var err error
	if strings.HasPrefix(id, "breathing:") && !assets {
		var value any
		value, err = h.callback(r.Context(), "mediaBreathing", user, j.New("op", "get", "id", id))
		if value != nil {
			preset, _ := plainMedia(value).(media.Record)
			file = media.Record{"preset": preset, "asset": media.PresetAsset(preset), "path": filepath.Join(h.root, "users", user, "breathing-presets", stringValue(preset["filename"]))}
		}
	} else {
		var value any
		value, err = h.mediaRun(r.Context(), user, "asset-file", media.Record{"id": id})
		file, _ = value.(media.Record)
	}
	if err != nil {
		return 0, nil, err, false
	}
	if file == nil {
		return 0, nil, failure{404, missing}, false
	}
	asset, _ := file["asset"].(media.Record)
	filename := stringValue(file["path"])
	open := func() (*os.File, func(), error) {
		if strings.HasPrefix(id, "breathing:") && !assets {
			f, err := storage.Open(filename)
			return f, func() {
				if f != nil {
					f.Close()
				}
			}, err
		}
		source, err := h.media.OpenSource(h.mediaScope(user), id)
		if os.IsNotExist(err) || (err == nil && source == nil) {
			return nil, nil, failure{404, "Asset file not found"}
		}
		if err != nil {
			return nil, nil, err
		}
		return source.File, func() { source.Close() }, nil
	}
	if !assets && query.Get("preview") == "1" {
		if !mediaTextPreview.MatchString(stringValue(asset["mimeType"])) {
			return 0, nil, failure{415, "Text preview is unavailable for this file type"}, false
		}
		f, close, err := open()
		if err != nil {
			return 0, nil, err, false
		}
		defer close()
		value, err := previewMediaFile(f)
		return 200, value, err, false
	}
	if query.Get("meta") == "1" {
		if assets {
			return 200, asset, nil, false
		}
		if strings.HasPrefix(id, "breathing:") {
			return 200, media.PresetLibraryDetails(file["preset"].(media.Record)), nil, false
		}
		value, err := h.mediaRun(r.Context(), user, "library-details", media.Record{"id": id})
		return 200, value, err, false
	}
	if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
		return 0, nil, failure{503, err.Error()}, false
	}
	if assets && asset["mimeType"] == "audio/vnd.clara.speech+json" && query.Get("stream") == "1" {
		err = h.speechMedia(w, r, user, id)
	} else {
		f, close, openErr := open()
		if openErr != nil {
			return 0, nil, openErr, false
		}
		defer close()
		err = streamMediaFile(w, r, asset, f, query.Get("download") == "1")
	}
	return 0, nil, err, err == nil
}

func (h *Handler) mediaLibraryHTTP(r *http.Request, user string) (any, error) {
	query := r.URL.Query()
	kind, source := query.Get("kind"), query.Get("source")
	if _, exists := query["kind"]; !exists {
		kind = "all"
	}
	if _, exists := query["source"]; !exists {
		source = "all"
	}
	if !containsString([]string{"all", "image", "audio", "video", "other"}, kind) {
		return nil, failure{400, "Invalid media type"}
	}
	if !containsString([]string{"all", "generated", "uploaded"}, source) {
		return nil, failure{400, "Invalid media source"}
	}
	search := query.Get("search")
	if len(j.CodeUnits(search)) > 255 {
		return nil, failure{400, "Search must be at most 255 characters"}
	}
	options := media.Record{"kind": kind, "source": source, "search": search}
	for _, key := range []string{"tags", "people", "keywords"} {
		values := []any{}
		for _, v := range query[key] {
			values = append(values, v)
		}
		labels, err := media.Labels(values, key)
		if err != nil {
			return nil, failure{400, err.Error()}
		}
		out := make([]any, len(labels))
		for i, value := range labels {
			out[i] = value
		}
		options[key] = out
	}
	defaultLimit := 48
	if len(options["keywords"].([]any)) > 0 {
		defaultLimit = 10
	}
	limit, err := boundedQueryInteger(query, "limit", defaultLimit, 1, 200)
	if err != nil {
		return nil, err
	}
	offset, err := boundedQueryInteger(query, "offset", 0, 0, 1000000)
	if err != nil {
		return nil, err
	}
	options["limit"], options["offset"] = limit, offset
	presets := []any{}
	if (kind == "all" || kind == "audio") && source != "uploaded" {
		value, err := h.callback(r.Context(), "mediaBreathing", user, j.New("op", "list"))
		if err != nil {
			return nil, err
		}
		presets, _ = value.([]any)
	}
	return h.mediaRun(r.Context(), user, "library-page", media.Record{"options": options, "presetFiles": plainMedia(presets)})
}

func containsString(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}

func previewMediaFile(file *os.File) (any, error) {
	buffer := make([]byte, 64*1024)
	n, err := io.ReadFull(file, buffer)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	text, _ := unicode.UTF8.NewDecoder().Bytes(buffer[:n])
	return j.New("text", string(text), "truncated", info.Size() > int64(n)), nil
}

func (h *Handler) mediaEffect(ctx context.Context, action, user string, args any) (any, error) {
	value, err := h.callback(ctx, action, user, args)
	if err != nil {
		return nil, err
	}
	reply, _ := value.(*j.Object)
	if reply == nil {
		return nil, errors.New("Invalid media execution reply")
	}
	if reply.Get("error") != nil {
		status, ok := j.Number(reply.Get("status")).(float64)
		if !ok || status < 400 || status > 599 {
			status = 500
		}
		return nil, failure{int(status), stringValue(reply.Get("error"))}
	}
	return reply.Get("result"), nil
}

func (h *Handler) speechMedia(w http.ResponseWriter, r *http.Request, user, id string) error {
	if h.streamEffect == nil {
		return failure{503, "Execution Core is temporarily unavailable"}
	}
	response, err := h.streamEffect(r.Context(), "streamSpeech", user, j.New("id", id))
	if err != nil {
		return err
	}
	defer response.Body.Close()
	for key, values := range response.Header {
		for _, value := range values {
			w.Header().Add(key, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	_ = http.NewResponseController(w).Flush()
	_, _ = io.Copy(flushedMediaWriter{w}, response.Body)
	return nil
}

type flushedMediaWriter struct{ http.ResponseWriter }

func (w flushedMediaWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	if err == nil {
		err = http.NewResponseController(w.ResponseWriter).Flush()
	}
	return n, err
}
