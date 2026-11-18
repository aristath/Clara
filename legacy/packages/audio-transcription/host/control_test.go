package host

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRecognitionMetadataNeedsOnlyItsOwnConfiguration(t *testing.T) {
	model := "fixture/model"
	revision := any("pinned")
	status := 200
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "languages": []string{"Greek"}, "models": map[string]any{"repo": model, "revision": revision}})
	}))
	defer server.Close()
	path := filepath.Join(t.TempDir(), "audio.json")
	config := map[string]any{"baseURL": server.URL, "model": "fixture/model", "limits": map[string]any{"maxResponseBytes": "67108864", "metadataTimeoutSeconds": "120"}}
	data, _ := json.Marshal(config)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	r := New(context.Background(), Config{AudioConfigPath: path})
	if _, err := r.RecognitionStatus(context.Background()); err != nil {
		t.Fatal("metadata depended on unrelated decoder/cache config", err)
	}
	model = "wrong/model"
	if _, err := r.RecognitionStatus(context.Background()); err == nil || !strings.Contains(err.Error(), "not loaded") {
		t.Fatal("model mismatch not reported", err)
	}
	model = "fixture/model"
	revision = nil
	if _, err := r.RecognitionStatus(context.Background()); err == nil || err.Error() != "Invalid ASR metadata" {
		t.Fatal("missing revision not reported", err)
	}
	revision = "pinned"
	status = 409
	if _, err := r.RecognitionStatus(context.Background()); err == nil || !strings.Contains(err.Error(), "busy") {
		t.Fatal("busy metadata not reported", err)
	}
}

func TestSpeechControlsReadCompleteResponses(t *testing.T) {
	for _, test := range []struct {
		name, path, body string
		status           int
		wantError        bool
	}{
		{"voices", "/v1/voices", `{"voices":[]}`, 200, false},
		{"trailing voices", "/v1/voices", `{"voices":[]} broken`, 200, true},
		{"clone opaque bytes", "/v1/voice-clone-prompt", `{"opaque":true}`, 200, false},
		{"clone missing body", "/v1/voice-clone-prompt", "", 204, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
				if q.URL.Path != test.path {
					t.Errorf("path %s", q.URL.Path)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(test.status)
				_, _ = w.Write([]byte(test.body))
			}))
			defer server.Close()
			r := New(context.Background(), Config{SpeechURL: server.URL})
			var err error
			if test.path == "/v1/voices" {
				_, err = r.SpeechVoices(context.Background())
			} else {
				var data []byte
				data, err = r.SpeechClonePrompt(context.Background(), nil)
				if err == nil && string(data) != test.body {
					t.Fatal("clone bytes changed")
				}
			}
			if (err != nil) != test.wantError {
				t.Fatalf("error: %v", err)
			}
		})
	}
}
