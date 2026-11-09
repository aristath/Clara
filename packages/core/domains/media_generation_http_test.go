package domains

import (
	"bytes"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestGenerationHTTPKeepsRetiredViewsAndPausesDuringStorageLoss(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Generation reads invoked a model") })
	directory := filepath.Join(h.root, "users", "user-1", "assets")
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	p := media.Record{"tool": "generate_image", "invocation_id": generationPrefix + "original:create", "job_id": "original-job", "parameters": media.Record{"model": "historical", "prompt": "Original scene"}}
	if _, err := h.media.Publish(directory, bytes.NewReader(pixels), media.Record{"id": "original-output", "filename": "original.png", "mimeType": "image/png", "provenance": p}, 1000); err != nil {
		t.Fatal(err)
	}
	call := func(method, path, user string) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, nil), user, false) {
			t.Fatal("Generation escaped native routing", path)
		}
		return w
	}
	for _, method := range []string{"GET", "DELETE"} {
		w := call(method, "/api/media-generations/original-job", "user-1")
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"assetIds":["original-output"]`) || !strings.Contains(w.Body.String(), `"model":"historical"`) {
			t.Fatal("Retired creation changed", method, w.Code, w.Body.String())
		}
		if w := call(method, "/api/media-generations/original-job", "user-2"); w.Code != 404 || !strings.Contains(w.Body.String(), "Creation not found") {
			t.Fatal("Another profile could read or stop a creation", w.Code, w.Body.String())
		}
	}
	if w := call("GET", "/api/media-generations", "user-1"); w.Code != 200 || w.Body.String() != `{"jobs":[]}` || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Code, w.Body.String(), w.Header())
	}
	held := directory + "-held"
	if err := os.Rename(directory, held); err != nil {
		t.Fatal(err)
	}
	if w := call("GET", "/api/media-generations/original-job", "user-1"); w.Code != 503 {
		t.Fatal("Unavailable source became a missing creation", w.Code, w.Body.String())
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("Missing observed assets were bootstrapped", err)
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	if w := call("GET", "/api/media-generations/original-job", "user-1"); w.Code != 200 {
		t.Fatal("Restored source did not recover", w.Code, w.Body.String())
	}
}

func TestGenerationHTTPClaimsInvalidPathsAndPreservesJSONErrors(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Invalid generation invoked a model") })
	for _, row := range []struct {
		method, path, body, user, message string
		status                            int
	}{
		{"GET", "/api/media-generations", "", "", "Login required", 401},
		{"POST", "/api/media-generations", "[", "user-1", "Invalid JSON", 400},
		{"POST", "/api/media-generations", "[]", "user-1", "JSON body must be an object", 400},
		{"POST", "/api/media/file/regenerate", "null", "user-1", "JSON body must be an object", 400},
		{"POST", "/api/media/file/regenerate", "{}", "user-1", "A valid request ID is required", 400},
		{"GET", "/api/media-generations/a/b", "", "user-1", "Not found", 404},
		{"POST", "/api/media/a/b/regenerate", "{}", "user-1", "Not found", 404},
		{"POST", "/api/media-generations/a", "{}", "user-1", "Not found", 404},
	} {
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(row.method, row.path, strings.NewReader(row.body)), row.user, false) || w.Code != row.status || !strings.Contains(w.Body.String(), row.message) {
			t.Fatal(row, w.Code, w.Body.String())
		}
	}
}
