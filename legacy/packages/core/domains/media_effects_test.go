package domains

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeMediaPresetEditingPrivacyAndStreaming(t *testing.T) {
	f := nativeSoundFixture(t)
	h, root := f.h, f.h.root
	directory := filepath.Join(root, "users", "user-1", "breathing-presets")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{
		"calm.wav":  "audio",
		"calm.json": `{"displayName":"Calm.wav","description":"Original prompt","sessionId":"private"}`,
	} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	call := func(method, path, input string) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, strings.NewReader(input)), "user-1", false) {
			t.Fatal("Unowned media route")
		}
		return w
	}
	if w := call("GET", "/api/media?kind=audio", ""); w.Code != 200 || !strings.Contains(w.Body.String(), "breathing:calm.wav") {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call("GET", "/api/media/breathing%3Acalm.wav?meta=1", ""); w.Code != 200 || strings.Contains(w.Body.String(), "private") {
		t.Fatal("Preset details exposed private provenance", w.Code, w.Body.String())
	}
	if w := call("GET", "/api/media/breathing%3Acalm.wav", ""); w.Code != 200 || w.Body.String() != "audio" {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call("PATCH", "/api/media/breathing%3Acalm.wav", `{"filename":"Relaxed.wav","tags":["quiet"]}`); w.Code != 200 || !strings.Contains(w.Body.String(), "Relaxed.wav") {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call("PATCH", "/api/media/breathing%3A..wav", `{}`); w.Code != 404 {
		t.Fatal("Invalid preset reached media owner", w.Code)
	}
	if w := call("DELETE", "/api/media/breathing%3Acalm.wav", ""); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call("GET", "/api/media/breathing%3Acalm.wav", ""); w.Code != 404 {
		t.Fatal(w.Code)
	}
	for _, name := range []string{"calm.wav", "calm.json", "calm.wav.label.json"} {
		if _, err := os.Stat(filepath.Join(directory, name)); !os.IsNotExist(err) {
			t.Fatal("Archive cleanup incomplete", name, err)
		}
	}
	if _, err := h.media.Publish(filepath.Join(root, "users", "user-1", "assets"), bytes.NewReader(j.Encode(j.New("text", "Original words", "mode", "custom", "language", "English"))), media.Record{"id": "speech", "filename": "speech.json", "mimeType": "audio/vnd.clara.speech+json", "buffer": true}, 123); err != nil {
		t.Fatal(err)
	}
	cancelled := make(chan struct{})
	executor := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/ogg")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte("OggS"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	}))
	defer executor.Close()
	h.SetStreamEffect(func(ctx context.Context, action, user string, args any) (*http.Response, error) {
		if action != "audioStream" || user != "user-1" || objectValue(objectValue(args).Get("input")).Get("input") != "Original words" || objectValue(args).Get("format") != "ogg" {
			t.Error("Speech execution contract changed")
		}
		r, _ := http.NewRequestWithContext(ctx, "GET", executor.URL, nil)
		return http.DefaultClient.Do(r)
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { h.Serve(w, r, "user-1", false) }))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/assets/speech?stream=1", nil)
	response, err := (&http.Client{Timeout: 5 * time.Second}).Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var prefix [4]byte
	if _, err := io.ReadFull(response.Body, prefix[:]); err != nil || string(prefix[:]) != "OggS" || response.Header.Get("Content-Type") != "audio/ogg" {
		t.Fatal("Speech stream was buffered or changed", err, response.Header)
	}
	cancel()
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("Speech cancellation did not reach its execution host")
	}
	h.SetStreamEffect(func(context.Context, string, string, any) (*http.Response, error) {
		return &http.Response{StatusCode: 422, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"message":"Invalid speech data"}`))}, nil
	})
	if w := call("GET", "/api/assets/speech?stream=1", ""); w.Code != 422 || w.Body.String() != `{"message":"Invalid speech data"}` {
		t.Fatal("Speech validation response was replaced", w.Code, w.Body.String())
	}
}
