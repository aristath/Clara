package domains

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
)

func TestMediaResponseKeepsSingleRangesPrivateHeadersAndSafeDownloads(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	directory := filepath.Join(h.root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader("0123456789"), media.Record{"id": "clip", "filename": "Δοκιμή \"clip\".mp4", "mimeType": "video/mp4"}, 1000); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, "clip.mp4")
	read := func(rangeHeader string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest("GET", "/api/assets/clip", nil)
		r.Header.Set("Range", rangeHeader)
		w := httptest.NewRecorder()
		if !h.Serve(w, r, "user-1", false) {
			t.Fatal("native media route unclaimed")
		}
		return w
	}
	for _, sample := range []struct {
		rangeHeader string
		status      int
		body        string
	}{{"", 200, "0123456789"}, {"bytes=2-5", 206, "2345"}, {"bytes=7-", 206, "789"}, {"bytes=-3", 206, "789"}, {"bytes=8-999", 206, "89"}, {"bytes=-999", 206, "0123456789"}, {"bytes=10-", 416, ""}, {"bytes=4-2", 416, ""}, {"bytes=-0", 416, ""}, {"bytes=0-1,4-5", 416, ""}, {"malformed", 416, ""}} {
		w := read(sample.rangeHeader)
		if w.Code != sample.status || w.Body.String() != sample.body || w.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatal("media range changed", sample, w.Code, w.Body.String())
		}
		if sample.status == 416 && w.Header().Get("Content-Range") != "bytes */10" {
			t.Fatal("invalid range lost file size", w.Header())
		}
	}
	if _, err := h.media.Publish(directory, strings.NewReader("active document"), media.Record{"id": "document", "filename": "Δοκιμή \"clip\".mp4", "mimeType": "text/html"}, 1000); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	h.Serve(w, httptest.NewRequest("GET", "/api/assets/document", nil), "user-1", false)
	if w.Code != 200 || w.Header().Get("Content-Disposition") != "attachment; filename*=UTF-8''%CE%94%CE%BF%CE%BA%CE%B9%CE%BC%CE%AE%20%22clip%22.mp4" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("active document download or Unicode filename changed", w.Code, w.Header())
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	w = read("")
	if w.Code != 200 || w.Header().Get("Content-Length") != "0" || w.Body.Len() != 0 {
		t.Fatal("empty bytes became unavailable", w.Code, w.Header(), w.Body.String())
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	w = read("")
	if w.Code != 404 {
		t.Fatal("missing bytes became an empty response", w.Code, w.Body.String())
	}
}
