package domains

import (
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"

	media "github.com/aristath/go-media"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Retained display/audio execution hosts authorize their files before using
// this owner-only reader. Streaming policy is shared with public media routes.
func (h *Handler) mediaFileHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		jsonResponse(w, 405, j.New("message", "Method not allowed"))
		return
	}
	input, err := body(r)
	if err == nil {
		asset, _ := plainMedia(input.Get("asset")).(media.Record)
		if scope, ok := plainMedia(input.Get("scope")).(media.Record); ok && stringValue(asset["id"]) != "" {
			var source *media.Source
			source, err = h.media.OpenSource(scope, stringValue(asset["id"]))
			if err == nil && source == nil {
				err = failure{404, "Asset file not found"}
			}
			if err == nil {
				defer source.Close()
				err = streamMediaFile(w, r, asset, source.File, input.Get("download") == true)
			}
		} else {
			err = streamMedia(w, r, asset, stringValue(input.Get("path")), input.Get("download") == true)
		}
	}
	if err != nil {
		status, message := 500, "Internal Server Error"
		if failure, ok := err.(failure); ok {
			status, message = failure.status, failure.message
		}
		jsonResponse(w, status, j.New("message", message))
	}
}

var mediaRange = regexp.MustCompile(`^bytes=(\d*)-(\d*)$`)

// Keep the existing single-range contract; ServeContent also accepts multipart
// ranges and conditional requests that this API has never supported.
func streamMedia(w http.ResponseWriter, r *http.Request, asset media.Record, path string, download bool) error {
	file, err := storage.Open(path)
	if os.IsNotExist(err) {
		return failure{404, "Asset file not found"}
	}
	if err != nil {
		return err
	}
	defer file.Close()
	return streamMediaFile(w, r, asset, file, download)
}

func streamMediaFile(w http.ResponseWriter, r *http.Request, asset media.Record, file *os.File, download bool) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}
	size := float64(info.Size())
	mime := stringValue(asset["mimeType"])
	lower := strings.ToLower(mime)
	inline := (strings.HasPrefix(lower, "image/") && !strings.HasPrefix(lower, "image/svg+xml")) || strings.HasPrefix(lower, "audio/") || strings.HasPrefix(lower, "video/")
	disposition := "inline"
	if download || !inline {
		disposition = "attachment"
	}
	h := w.Header()
	h.Set("Content-Type", mime)
	h.Set("Accept-Ranges", "bytes")
	h.Set("Cache-Control", "private, no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Disposition", disposition+"; filename*=UTF-8''"+mediaFilename(stringValue(asset["filename"])))
	start, end := float64(0), size-1
	rangeHeader := r.Header.Get("Range")
	status := 200
	if rangeHeader != "" {
		parts := mediaRange.FindStringSubmatch(rangeHeader)
		if parts != nil && (parts[1] != "" || parts[2] != "") {
			if parts[1] == "" {
				suffix, _ := strconv.ParseFloat(parts[2], 64)
				start = math.Max(0, size-suffix)
			} else {
				start, _ = strconv.ParseFloat(parts[1], 64)
				if parts[2] != "" {
					value, _ := strconv.ParseFloat(parts[2], 64)
					end = math.Min(value, end)
				}
			}
		}
		valid := parts != nil && (parts[1] != "" || parts[2] != "") && safeMediaOffset(start) && safeMediaOffset(end) && start <= end && start < size
		if valid && parts[1] == "" {
			suffix, _ := strconv.ParseFloat(parts[2], 64)
			valid = suffix != 0
		}
		if !valid {
			h.Set("Content-Range", fmt.Sprintf("bytes */%d", info.Size()))
			w.WriteHeader(416)
			return nil
		}
		h.Set("Content-Range", fmt.Sprintf("bytes %.0f-%.0f/%d", start, end, info.Size()))
		status = 206
	}
	length := int64(math.Max(0, end-start+1))
	h.Set("Content-Length", strconv.FormatInt(length, 10))
	if length > 0 {
		if _, err = file.Seek(int64(start), io.SeekStart); err != nil {
			return err
		}
	}
	w.WriteHeader(status)
	if length > 0 {
		_, _ = io.CopyN(w, file, length)
	}
	return nil
}

func safeMediaOffset(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && math.Trunc(value) == value && math.Abs(value) <= 9007199254740991
}

func mediaFilename(filename string) string {
	var out strings.Builder
	const hex = "0123456789ABCDEF"
	for _, b := range []byte(filename) {
		if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.ContainsRune("-_.!~", rune(b)) {
			out.WriteByte(b)
			continue
		}
		if b == '*' {
			out.WriteString("%2a")
			continue
		}
		out.WriteByte('%')
		out.WriteByte(hex[b>>4])
		out.WriteByte(hex[b&15])
	}
	return out.String()
}
