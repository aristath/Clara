package host

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	"github.com/coder/websocket"
)

func pairedBackend(t *testing.T, spoken string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		conn, err := websocket.Accept(w, q, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		if _, _, err = conn.Read(q.Context()); err != nil {
			return
		}
		data, _ := json.Marshal(map[string]any{"type": "ready", "model": "model"})
		if conn.Write(q.Context(), websocket.MessageText, data) != nil {
			return
		}
		for {
			kind, data, err := conn.Read(q.Context())
			if err != nil {
				return
			}
			event := map[string]any{"type": "partial", "text": spoken, "language": "English", "durationMs": 80, "model": "model"}
			if kind == websocket.MessageText {
				event["type"] = "final"
			}
			data, _ = json.Marshal(event)
			if conn.Write(q.Context(), websocket.MessageText, data) != nil {
				return
			}
			if event["type"] == "final" {
				return
			}
		}
	}))
}
func TestPairedRecognitionKeepsEndpointIndicesAndHealthyMicrophones(t *testing.T) {
	first := pairedBackend(t, "Clara, turn on the light")
	defer first.Close()
	second := pairedBackend(t, "Clara, turn on the lights")
	defer second.Close()
	config := transcription.Config{Model: "fixture/model", StreamingBaseURLs: []string{first.URL, second.URL}, Limits: transcription.Limits{MaxAudioBytes: 1073741824, MaxResponseBytes: 67108864, MaxPendingAudioBytes: 67108864, MetadataTimeoutSeconds: 120}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	devices := []microphone{{Device: Device{ID: "a", Label: "First"}, BackendIndex: 0}, {Device: Device{ID: "b", Label: "Second"}, BackendIndex: 1}}
	var mu sync.Mutex
	var partials []string
	pair, err := openPaired(ctx, config, devices, "Clara", func(value string) { mu.Lock(); partials = append(partials, value); mu.Unlock() })
	if err != nil {
		t.Fatal(err)
	}
	defer pair.Cancel()
	pair.Write(map[string][]byte{"a": {1, 0}, "b": {2, 0}})
	result, err := pair.Finish()
	if err != nil {
		t.Fatal(err)
	}
	want := []VoiceTranscription{{DeviceID: "a", Label: "First", Text: "turn on the light"}, {DeviceID: "b", Label: "Second", Text: "turn on the lights"}}
	if !reflect.DeepEqual(result.Transcriptions, want) || result.Text != combinedTranscript(want) {
		t.Fatalf("alternative transcripts changed: %#v", result)
	}
	mu.Lock()
	if len(partials) != 2 {
		t.Fatalf("partials missing: %#v", partials)
	}
	mu.Unlock()
	// If the earlier selected microphone is absent, the remaining microphone
	// still uses backend 1; selection indices are never compressed.
	one, err := openPaired(ctx, config, devices[1:], "Clara", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer one.Cancel()
	one.Write(map[string][]byte{"b": {1, 0}})
	remaining, err := one.Finish()
	if err != nil || remaining.Text != "turn on the lights" {
		t.Fatalf("remaining microphone was remapped: %#v %v", remaining, err)
	}
	partial, err := openPaired(ctx, config, devices, "Clara", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer partial.Cancel()
	partial.Drop("a", "Microphone disconnected")
	partial.Write(map[string][]byte{"b": {1, 0}})
	healthy, err := partial.Finish()
	if err != nil || healthy.Text != "turn on the lights" || healthy.Transcriptions[0].Error != "Microphone disconnected" {
		t.Fatalf("failing microphone disabled healthy audio: %#v %v", healthy, err)
	}
}
