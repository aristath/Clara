package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"golang.org/x/text/encoding/unicode"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func (h *Handler) chatMedia(w http.ResponseWriter, r *http.Request, user string) error {
	owner := user
	if raw, present := r.URL.Query()["user"]; present {
		if len(raw) == 0 || raw[0] == "" {
			return failure{400, "Invalid media owner"}
		}
		id, err := h.userID(raw[0])
		if err != nil || id != raw[0] {
			return failure{400, "Invalid media owner"}
		}
		owner = id
		if owner != user && r.Context().Value(localMediaKey{}) != true {
			return failure{403, "Media belongs to another profile"}
		}
	}
	file, info, err := (workspace.Workspace{Root: h.root, UserID: owner}).Open(r.Context(), r.URL.Query().Get("path"))
	if err != nil {
		return failure{400, err.Error()}
	}
	defer file.Close()
	if !media.TemporalVisual(info.MimeType) {
		return failure{415, "Only video and GIF attachments are available here"}
	}
	if err := h.rememberObservations(context.WithoutCancel(r.Context())); err != nil {
		return failure{503, err.Error()}
	}
	w.Header().Set("Content-Type", info.MimeType)
	w.Header().Set("Content-Length", fmt.Sprint(info.SizeBytes))
	w.Header().Set("Content-Disposition", `inline; filename="`+strings.ReplaceAll(info.Filename, `"`, "")+`"`)
	w.Header().Set("Cache-Control", "private, max-age=300")
	_, _ = io.Copy(w, file)
	return nil
}

type uploadedMedia struct {
	name, mime string
	data       []byte
}

func (h *Handler) assetUploadHTTP(r *http.Request, user string) (any, error) {
	contentType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil {
		return nil, err
	}
	if contentType == "application/x-www-form-urlencoded" {
		return nil, failure{400, "file is required"}
	}
	if contentType != "multipart/form-data" || params["boundary"] == "" {
		return nil, errors.New("Invalid multipart form data")
	}
	data, err := readRequestBytes(r)
	if err != nil {
		return nil, err
	}
	normalizeBlobHeaders(data, params["boundary"])
	reader := multipart.NewReader(bytes.NewReader(data), params["boundary"])
	var file *uploadedMedia
	fileSeen, sourceSeen := false, false
	origin := "upload"
	for {
		part, err := reader.NextRawPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(part)
		if err != nil {
			return nil, err
		}
		_, disposition, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil {
			return nil, err
		}
		filename, isFile := disposition["filename"]
		if part.Header.Get("Content-Transfer-Encoding") == "base64" {
			data = j.DecodeBase64(string(data))
		}
		filename, _ = unicode.UTF8.NewDecoder().String(filename)
		if part.FormName() == "file" && !fileSeen {
			fileSeen = true
			if isFile {
				declared := part.Header.Get("Content-Type")
				if declared == "" {
					declared = "text/plain"
				}
				for _, c := range declared {
					if c < 32 || c > 126 {
						declared = ""
						break
					}
				}
				file = &uploadedMedia{name: filename, mime: strings.ToLower(declared), data: data}
			}
		}
		if part.FormName() == "source" && !sourceSeen {
			sourceSeen = true
			if !isFile && string(data) == "camera" {
				origin = "camera"
			}
		}
	}
	if file == nil {
		return nil, failure{400, "file is required"}
	}
	name, err := media.Filename(file.name)
	if err != nil {
		return nil, failure{400, err.Error()}
	}
	inferred := workspace.MimeType(name)
	if strings.HasPrefix(file.mime, "image/") || strings.HasPrefix(inferred, "image/") {
		return h.uploadedAsset(r.Context(), user, file.data, file.name, file.mime, origin, nil)
	}
	if inferred == "application/octet-stream" && file.mime != "" {
		inferred = file.mime
	}
	row, err := h.publishMedia(r.Context(), filepath.Join(h.root, "users", user, "assets"), bytes.NewReader(file.data), media.Record{"id": uuid(), "filename": name, "mimeType": inferred, "source": origin, "buffer": true}, float64(time.Now().UnixMilli()))
	if err != nil {
		return nil, err
	}
	return media.AssetFromRecord(row, false), nil
}

// Request.formData accepts control bytes in a part's MIME value, then Blob
// clears that type. Keep that behavior while retaining Go's multipart parser.
// Only MIME header values change; file contents remain byte-for-byte intact.
func normalizeBlobHeaders(data []byte, boundary string) {
	marker, headers := []byte("--"+boundary), false
	for len(data) > 0 {
		line, rest, _ := bytes.Cut(data, []byte{'\n'})
		data = rest
		line = bytes.TrimSuffix(line, []byte{'\r'})
		if bytes.Equal(bytes.TrimRight(line, " \t"), marker) {
			headers = true
			continue
		}
		if len(line) == 0 {
			headers = false
		}
		name, value, found := bytes.Cut(line, []byte{':'})
		if !headers || !found || !bytes.EqualFold(name, []byte("Content-Type")) {
			continue
		}
		for i, c := range value {
			if c < 32 && c != '\t' || c == 127 {
				value[i] = 128 // A valid MIME-header byte, invalid in a Blob type.
			}
		}
	}
}

// Normalization decisions belong here; the retained host supervises the actual
// codec execution until its execution/resource handoff.
func (h *Handler) uploadedAsset(ctx context.Context, user string, data []byte, filename, declared, source string, scope media.Record) (any, error) {
	q := h.mediaScope(user)
	for key, value := range scope {
		q[key] = value
	}
	options := media.UploadOptions(data, j.UTF8(filename), declared, source, uuid())
	convert, err := h.media.Run(media.Record{"op": "model-image-conversion", "mimeType": options["mimeType"]})
	if err != nil {
		return nil, err
	}
	if convert == true {
		q["op"], q["data"], q["options"] = "upload-image", base64.StdEncoding.EncodeToString(data), options
		value, err := h.mediaEffect(ctx, "mediaProcessing", user, orderedMedia(q))
		if err != nil {
			return nil, err
		}
		record, _ := plainMedia(value).(media.Record)
		if stringValue(record["id"]) == "" {
			return nil, errors.New("Invalid normalized media result")
		}
		if record["storageKey"] != nil {
			return media.AssetFromRecord(record, false), nil
		}
		return record, nil
	}
	row, err := h.publishMedia(ctx, stringValue(q["directory"]), bytes.NewReader(data), options, float64(time.Now().UnixMilli()))
	if err != nil {
		return nil, err
	}
	return media.AssetFromRecord(row, false), nil
}

var attachmentMIME = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*$`)

func (h *Handler) attachmentUploadHTTP(r *http.Request, user string) (any, error) {
	if r.Body == nil || r.Body == http.NoBody && len(r.Header.Values("X-Clara-Filename")) == 0 && r.Header.Get("Content-Type") == "" {
		return nil, failure{400, "file body is required"}
	}
	filename := r.Header.Get("X-Clara-Filename")
	if filename == "" {
		filename = "attachment"
	} else if decoded, err := url.PathUnescape(filename); err == nil && utf8.ValidString(decoded) {
		filename = decoded
	}
	filename = strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return '_'
		}
		return r
	}, filename)
	filename = j.SliceUTF16(j.Trim(filepath.Base(filename)), 0, 240)
	if filename == "" || filename == "." || filename == ".." {
		filename = "attachment"
	}
	inferred := workspace.MimeType(filename)
	declared := strings.ToLower(j.Trim(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]))
	mimeType := inferred
	if inferred == "application/octet-stream" && attachmentMIME.MatchString(declared) {
		mimeType = declared
	}
	imageFamily := strings.HasPrefix(mimeType, "image/") || strings.HasPrefix(inferred, "image/")
	image := imageFamily && !media.TemporalVisual(mimeType) && !media.TemporalVisual(inferred)
	limit, message := int64(512*1024*1024), "Attachments may be up to 512 MiB"
	if imageFamily {
		limit, message = 32*1024*1024, "Image attachments may be up to 32 MiB"
	}
	if advertised, ok := j.Number(r.Header.Get("Content-Length")).(float64); ok && !math.IsNaN(advertised) && !math.IsInf(advertised, 0) && advertised > float64(limit) {
		return nil, failure{413, message}
	}
	reader := &attachmentBody{Reader: r.Body, remaining: limit, message: message}
	if image {
		data, err := io.ReadAll(reader)
		if err != nil {
			return nil, err
		}
		value, err := h.uploadedAsset(r.Context(), user, data, filename, mimeType, "upload", nil)
		if err != nil {
			return nil, err
		}
		asset := value.(media.Record)
		return j.New("type", "image", "assetId", asset["id"], "mimeType", asset["mimeType"], "filename", asset["filename"], "url", asset["url"], "width", asset["width"], "height", asset["height"], "sizeBytes", asset["sizeBytes"], "source", "upload"), nil
	}
	directory := filepath.Join(h.root, "users", user, "assets")
	row, err := h.publishMedia(r.Context(), directory, reader, media.Record{"id": uuid(), "filename": j.UTF8(filename), "mimeType": mimeType, "source": "upload", "stream": true}, float64(time.Now().UnixMilli()))
	if err != nil {
		return nil, err
	}
	path, err := filepath.Rel(h.root, filepath.Join(directory, stringValue(row["storageKey"])))
	if err != nil {
		return nil, err
	}
	path = filepath.ToSlash(path)
	return j.New("type", "external_context", "source", "web_upload", "label", filename, "uri", "@/"+path, "mimeType", mimeType, "sizeBytes", row["sizeBytes"], "text", "Attached "+mimeType+" file available in your assets at @/"+path, "capturedAt", float64(time.Now().UnixMilli()), "untrusted", true), nil
}

type attachmentBody struct {
	io.Reader
	remaining int64
	message   string
}

func (r *attachmentBody) Read(p []byte) (int, error) {
	p = p[:min(int64(len(p)), r.remaining+1)]
	n, err := r.Reader.Read(p)
	if int64(n) > r.remaining {
		return 0, failure{413, r.message}
	}
	r.remaining -= int64(n)
	return n, err
}

func (h *Handler) publishMedia(ctx context.Context, directory string, input io.Reader, options media.Record, now float64) (media.Record, error) {
	if err := h.media.PreparePublication(directory, options); err != nil {
		return nil, err
	}
	if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
		return nil, mediaObservationError{err}
	}
	return h.media.Publish(directory, input, options, now)
}

// An unavailable receipt mirror precedes publication. Keep accepted producer
// bytes for repair instead of reporting this as a definitive media failure.
type mediaObservationError struct{ error }

func (e mediaObservationError) Unwrap() error { return e.error }
