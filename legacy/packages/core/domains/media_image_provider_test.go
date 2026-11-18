package domains

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestImageAppReferencesStreamWithProfilePermissionsAndNoLocalImageCopy(t *testing.T) {
	var pixels bytes.Buffer
	if err := png.Encode(&pixels, image.NewRGBA(image.Rect(0, 0, 64, 64))); err != nil {
		t.Fatal(err)
	}
	data := pixels.Bytes()
	hash := sha256.Sum256(data)
	var changed atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer controlled-token" {
			t.Error("Private API token missing")
			w.WriteHeader(401)
			return
		}
		if r.URL.Path != "/api/jobs/accepted-image/image" {
			t.Errorf("Unexpected remote path: %s", r.URL.Path)
			w.WriteHeader(404)
			return
		}
		if changed.Load() {
			w.Write([]byte("changed image"))
			return
		}
		if r.Header.Get("Range") != "" {
			w.Header().Set("Content-Range", "bytes 0-7/"+fmt.Sprint(len(data)))
			w.WriteHeader(206)
			w.Write(data[:8])
			return
		}
		w.Header().Set("Content-Length", fmt.Sprint(len(data)))
		w.Write(data)
	}))
	defer upstream.Close()
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	if err := os.MkdirAll(filepath.Join(h.root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.root, "shared", "image-app.json"), j.Encode(j.New("baseUrl", upstream.URL, "token", "controlled-token")), 0600); err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(h.root, "users", "user-1", "assets")
	record := media.Record{"id": "remote-image", "filename": "vase.png", "mimeType": "image/png", "sizeBytes": len(data), "sha256": fmt.Sprintf("%x", hash), "width": 64, "height": 64, "createdAt": 1, "source": "tool", "description": "A vase", "people": []any{}, "tags": []any{}, "provenance": media.Record{"tool": "generate_image"}, "imageApp": media.Record{"jobId": "accepted-image", "linkId": "client-link"}}
	if _, err := h.mediaRun(t.Context(), "user-1", "register-image-reference", media.Record{"record": record}); err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	_, _, err, sent := h.mediaHTTP(recorder, httptest.NewRequest("GET", "http://example.test/api/assets/remote-image", nil), "user-1")
	if err != nil || !sent || !bytes.Equal(recorder.Body.Bytes(), data) {
		t.Fatalf("Referenced image failed to stream: %v %v", sent, err)
	}
	recorder = httptest.NewRecorder()
	request := httptest.NewRequest("GET", "http://example.test/api/assets/remote-image", nil)
	request.Header.Set("Range", "bytes=0-7")
	_, _, err, sent = h.mediaHTTP(recorder, request, "user-1")
	if err != nil || !sent || recorder.Code != 206 || !bytes.Equal(recorder.Body.Bytes(), data[:8]) {
		t.Fatal("Image proxy lost byte-range handling", err)
	}
	_, _, err, sent = h.mediaHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "http://example.test/api/assets/remote-image", nil), "user-2")
	if err == nil || sent {
		t.Fatal("Another profile could read a private referenced image")
	}
	source, err := h.media.OpenSource(t.Context(), h.mediaScope("user-1"), "remote-image")
	if err != nil {
		t.Fatal(err)
	}
	sourceBytes, err := io.ReadAll(source.File)
	target, _ := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", source.File.Fd()))
	source.Close()
	if err != nil || !bytes.Equal(sourceBytes, data) || !strings.Contains(target, "memfd:image-source") {
		t.Fatal("Model read did not use an anonymous in-memory source", target, err)
	}
	sourceInfo, sourceData, err := h.imageSource(t.Context(), "user-1", "remote-image")
	if err != nil || sourceInfo.Get("path") != "remote-image" || !bytes.Equal(sourceData, data) {
		t.Fatal("App-owned image could not be used as an editing source", err)
	}
	videoInput, err := h.videoReference(t.Context(), "user-1", "remote-image", "image")
	if err != nil || videoInput.Get("mime") != "image/png" {
		t.Fatal("App-owned image could not be used as a video reference", err)
	}
	viewed := mediaToolResult(t, h, "user-1", "view_image", j.New("asset_id", "remote-image"))
	if viewed.Get("ok") != true || len(values(viewed.Get("observations"))) != 1 {
		t.Fatal("Image inspection lost its native observation")
	}
	display := h.prepareDisplay(t.Context(), "user-1", j.New("op", "prepare", "name", "display_set", "args", j.New("mode", "media", "asset_id", "remote-image")))
	plan := objectValue(display.Get("result"))
	if plan.Get("image") == nil || plan.Get("file") != nil {
		t.Fatal("Display preparation still requires a copied local file", string(j.Encode(display)))
	}
	attached := mediaToolResult(t, h, "user-1", "attach_image", j.New("data_url", "data:image/png;base64,"+base64.StdEncoding.EncodeToString(data)))
	if objectValue(values(attached.Get("attachments"))[0]).Get("assetId") != "remote-image" {
		t.Fatal("Attaching identical bytes did not reuse the app-owned image", string(j.Encode(attached)))
	}
	var received atomic.Int32
	phone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		raw, _ := io.ReadAll(r.Body)
		if !bytes.Equal(raw, data) || r.Header.Get("Content-Type") != "image/png" {
			t.Error("Display did not receive the original app-owned image")
		}
		jsonResponse(w, 200, j.New("ok", true))
	}))
	defer phone.Close()
	if err := os.WriteFile(filepath.Join(h.root, "shared", "phone-display.json"), j.Encode(j.New("url", phone.URL, "token", "controlled-display-token-32-characters-long")), 0600); err != nil {
		t.Fatal(err)
	}
	physical := NewExecutionProvider(h.root, nil)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := physical.Close(ctx); err != nil {
			t.Error(err)
		}
	}()
	displayed := physical.displayRequest(t.Context(), "user-1", plan)
	if displayed.Get("failure") != nil || received.Load() != 1 {
		t.Fatal("Display could not read the app-owned image", string(j.Encode(displayed)))
	}
	changed.Store(true)
	if source, err := h.media.OpenSource(t.Context(), h.mediaScope("user-1"), "remote-image"); err == nil {
		source.Close()
		t.Fatal("Changed remote bytes replaced the recorded image")
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 1 || entries[0].Name() != "remote-image.meta.json" {
		t.Fatal("Image reads copied bytes into Clara", entries, err)
	}
}

func TestImageAppClientDoesNotFollowCredentialRedirects(t *testing.T) {
	var requests atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requests.Add(1) }))
	defer target.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, target.URL, 302) }))
	defer redirect.Close()
	provider := &imageProvider{baseURL: redirect.URL, token: "controlled-token"}
	response, err := provider.request(t.Context(), http.MethodGet, "/api/jobs/image/image", "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 302 || requests.Load() != 0 {
		t.Fatal("Image credentials could follow a service redirect")
	}
}
