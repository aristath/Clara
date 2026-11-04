package host

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	transcription "github.com/aristath/go-audio-transcription"
	"github.com/coder/websocket"
)

func streamFixture(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile("testdata/streams-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var result map[string]any
	if err = json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestSpeechTypeScriptPredecessor(t *testing.T) {
	cases := streamFixture(t)["speech"].([]any)
	data, err := os.ReadFile("testdata/speech-edges-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var extra []map[string]any
	if err = json.Unmarshal(data, &extra); err != nil {
		t.Fatal(err)
	}
	for _, row := range extra {
		row["lines"] = []any{row["body"]}
		cases = append(cases, row)
	}
	for _, value := range cases {
		row := value.(map[string]any)
		t.Run(row["name"].(string), func(t *testing.T) {
			var wire strings.Builder
			for i, line := range row["lines"].([]any) {
				if i > 0 {
					wire.WriteByte('\n')
				}
				if s, ok := line.(string); ok {
					wire.WriteString(s)
				} else {
					data, _ := json.Marshal(line)
					wire.Write(data)
				}
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
				if q.URL.Path != "/v1/audio/speech/stream" || q.Method != "POST" {
					t.Errorf("unexpected speech request %s %s", q.Method, q.URL.Path)
					http.Error(w, "bad request", 400)
					return
				}
				w.Header().Set("Content-Type", "application/x-ndjson")
				data := wire.String()
				for len(data) > 0 {
					n := min(7, len(data))
					fmt.Fprint(w, data[:n])
					w.(http.Flusher).Flush()
					data = data[n:]
				}
			}))
			defer server.Close()
			r := New(context.Background(), Config{SpeechURL: server.URL, SpeechTimeoutMS: 10000})
			chunks := []string{}
			metadata, err := r.Speech(context.Background(), map[string]any{"input": "fixture", "mode": "custom", "language": "English"}, func(pcm []byte) error { chunks = append(chunks, base64.StdEncoding.EncodeToString(pcm)); return nil })
			var failure any
			if err != nil {
				failure = err.Error()
			}
			if !reflect.DeepEqual(jsonValue(t, chunks), row["chunks"]) {
				t.Fatalf("audio differs: %#v != %#v", chunks, row["chunks"])
			}
			if failure != row["error"] {
				t.Fatalf("failure differs: %v != %v", failure, row["error"])
			}
			if !reflect.DeepEqual(jsonValue(t, metadata), row["metadata"]) {
				t.Fatalf("receipt differs: %#v != %#v", jsonValue(t, metadata), row["metadata"])
			}
		})
	}
}

func TestSpeechIsIncrementalAndCanceledRequestStops(t *testing.T) {
	first := make(chan struct{})
	stopped := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		w.Header().Set("Content-Type", "application/x-ndjson")
		fmt.Fprintln(w, `{"type":"audio","pcm":"AIAAQA=="}`)
		w.(http.Flusher).Flush()
		close(first)
		<-q.Context().Done()
		close(stopped)
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := New(context.Background(), Config{SpeechURL: server.URL, SpeechTimeoutMS: 10000})
	received := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := r.Speech(ctx, map[string]any{"input": "fixture"}, func(pcm []byte) error {
			if len(pcm) != 4 {
				return fmt.Errorf("truncated PCM")
			}
			close(received)
			return nil
		})
		done <- err
	}()
	select {
	case <-received:
	case <-time.After(3 * time.Second):
		t.Fatal("speech buffered until completion")
	}
	<-first
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("canceled speech was acknowledged as completed")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("speech did not cancel")
	}
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("speech producer stayed connected after cancellation")
	}
}

func TestLiveRecognitionTypeScriptPredecessor(t *testing.T) {
	fixture := streamFixture(t)["recognition"].(map[string]any)
	model := fixture["model"].(string)
	frames := []any{}
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		if q.URL.Path != "/v1/asr/stream" {
			t.Errorf("wrong stream endpoint %s", q.URL.Path)
			http.Error(w, "bad", 400)
			return
		}
		conn, err := websocket.Accept(w, q, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		for {
			kind, data, err := conn.Read(q.Context())
			if err != nil {
				return
			}
			var frame any
			if kind == websocket.MessageBinary {
				frame = map[string]any{"binary": base64.StdEncoding.EncodeToString(data)}
			} else {
				if err = json.Unmarshal(data, &frame); err != nil {
					t.Error(err)
					return
				}
			}
			mu.Lock()
			frames = append(frames, frame)
			mu.Unlock()
			event := map[string]any{"model": model}
			if kind == websocket.MessageBinary {
				event["type"] = "partial"
				event["text"] = "hello"
				event["language"] = "English"
				event["durationMs"] = 1000
			} else if frame.(map[string]any)["type"] == "finish" {
				event["type"] = "final"
				event["text"] = "hello world"
				event["language"] = "English"
				event["durationMs"] = 1000
			} else {
				event["type"] = "ready"
			}
			data, _ = json.Marshal(event)
			if err = conn.Write(q.Context(), websocket.MessageText, data); err != nil {
				return
			}
			if event["type"] == "final" {
				return
			}
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	config := transcription.Config{Model: "fixture/" + model, Limits: transcription.Limits{MaxAudioBytes: 1073741824, MaxPendingAudioBytes: 67108864, MaxResponseBytes: 67108864, MetadataTimeoutSeconds: 120}}
	partials := []RecognitionEvent{}
	stream := OpenRecognition(ctx, config, server.URL, map[string]any{"language": "Greek", "context": "fixture", "max_new_tokens": 123}, func(event RecognitionEvent) { partials = append(partials, event) })
	defer stream.Cancel()
	stream.Write([]byte{1, 2, 3, 4})
	final, err := stream.Finish()
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(jsonValue(t, frames), fixture["frames"]) {
		t.Fatalf("ASR request frames differ: %#v != %#v", frames, fixture["frames"])
	}
	if !reflect.DeepEqual(jsonValue(t, partials), fixture["partials"]) {
		t.Fatalf("ASR partials differ: %#v", partials)
	}
	if !reflect.DeepEqual(jsonValue(t, final), fixture["final"]) {
		t.Fatalf("ASR final differs: %#v", final)
	}
}

func TestTranscriptTextTypeScriptPredecessor(t *testing.T) {
	_, fixture, _ := fixtureRuntime(t)
	for _, value := range fixture["words"].([]any) {
		row := value.(map[string]any)
		if got := transcriptWords(row["text"].(string)); got != row["normalized"] {
			t.Errorf("normalization %q != %q", got, row["normalized"])
		}
	}
	for _, value := range fixture["wake"].([]any) {
		row := value.(map[string]any)
		if got := stripWakePhrase(row["text"].(string), row["phrase"].(string)); got != row["stripped"] {
			t.Errorf("wake prefix %q != %q", got, row["stripped"])
		}
	}
	for _, value := range fixture["combined"].([]any) {
		row := value.(map[string]any)
		var records []VoiceTranscription
		data, _ := json.Marshal(row["items"])
		if err := json.Unmarshal(data, &records); err != nil {
			t.Fatal(err)
		}
		if got := combinedTranscript(records); got != row["text"] {
			t.Errorf("combined %q != %q", got, row["text"])
		}
	}
	for _, value := range fixture["languages"].([]any) {
		row := value.(map[string]any)
		var input *string
		if s, ok := row["input"].(string); ok {
			input = &s
		}
		if got := jsonValue(t, recognitionLanguageCode(input)); !reflect.DeepEqual(got, row["output"]) {
			t.Errorf("language %#v != %#v", got, row["output"])
		}
	}
	for _, value := range fixture["transcripts"].([]any) {
		row := value.(map[string]any)
		var event RecognitionEvent
		data, _ := json.Marshal(row["event"])
		if err := json.Unmarshal(data, &event); err != nil {
			t.Fatal(err)
		}
		if got := jsonValue(t, streamTranscript(event)); !reflect.DeepEqual(got, row["result"]) {
			t.Errorf("transcript %#v != %#v", got, row["result"])
		}
	}
}

func TestWakePrefixUsesThePredecessorsUnicodeWhitespace(t *testing.T) {
	data, err := os.ReadFile("testdata/wake-whitespace-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var rows []struct{ Text, Phrase, Stripped string }
	if err = json.Unmarshal(data, &rows); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		if got := stripWakePhrase(row.Text, row.Phrase); got != row.Stripped {
			t.Errorf("wake prefix differs for %q: %q != %q", row.Text, got, row.Stripped)
		}
	}
}
