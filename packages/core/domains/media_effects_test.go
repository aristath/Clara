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

func TestMediaHTTPRetainsPresetEditingAndStreamingExecutionHosts(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "data/runtime.json"), []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	preset := j.New("filename", "calm.wav", "displayName", "Calm.wav", "sizeBytes", 5, "createdAt", 123, "provenance", j.New("tool", "start_breathing", "session_id", "private"))
	busy, deleted, edits := false, false, 0
	h := New(root, root, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if user != "user-1" {
			t.Error("Execution host lost profile")
		}
		q := objectValue(args)
		switch action {
		case "domainObservations":
			return nil, nil
		case "mediaBreathing":
			switch q.Get("op") {
			case "list":
				if deleted {
					return []any{}, nil
				}
				return []any{preset}, nil
			case "get":
				if deleted {
					return nil, nil
				}
				return preset, nil
			case "update":
				edits++
				if busy {
					return j.New("error", "Generation busy", "status", 409), nil
				}
				preset.Set("displayName", objectValue(q.Get("value")).Get("filename"))
				return j.New("result", orderedMedia(media.PresetAsset(plainMedia(preset).(media.Record)))), nil
			case "delete":
				if busy {
					return j.New("error", "Generation busy", "status", 409), nil
				}
				deleted = true
				return j.New("result", true), nil
			}
		}
		t.Errorf("Unexpected execution callback %s", action)
		return nil, nil
	})
	defer h.Close()
	dir := filepath.Join(root, "users", "user-1", "breathing-presets")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "calm.wav"), []byte("audio"), 0600); err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body string) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, path, strings.NewReader(body)), "user-1", false) {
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
	if w := call("PATCH", "/api/media/breathing%3Acalm.wav", `{"filename":"Relaxed.wav"}`); w.Code != 200 || !strings.Contains(w.Body.String(), "Relaxed.wav") {
		t.Fatal(w.Code, w.Body.String())
	}
	busy = true
	if w := call("PATCH", "/api/media/breathing%3Acalm.wav", `{"filename":"Busy.wav"}`); w.Code != 409 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call("DELETE", "/api/media/breathing%3Acalm.wav", ""); w.Code != 409 || deleted {
		t.Fatal("Busy preset was removed", w.Code)
	}
	if w := call("PATCH", "/api/media/breathing%3A..wav", `{}`); w.Code != 404 || edits != 2 {
		t.Fatal("Invalid preset reached execution", w.Code, edits)
	}
	busy = false
	if w := call("DELETE", "/api/media/breathing%3Acalm.wav", ""); w.Code != 200 || !deleted {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call("GET", "/api/media/breathing%3Acalm.wav", ""); w.Code != 404 {
		t.Fatal(w.Code)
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
