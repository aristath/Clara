package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestNativeSpeechMediaEncodesRealOpusAndChecksItsReceipt(t *testing.T) {
	encoder, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatal(err)
	}
	pcm := bytes.Repeat([]byte{0, 32}, 24000)
	var submissions atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		submissions.Add(1)
		w.Header().Set("Content-Type", "application/x-ndjson")
		events := json.NewEncoder(w)
		for offset := 0; offset < len(pcm); offset += 8000 {
			_ = events.Encode(map[string]any{"type": "audio", "pcm": base64.StdEncoding.EncodeToString(pcm[offset:min(offset+8000, len(pcm))])})
		}
		_ = events.Encode(map[string]any{"type": "done", "metadata": map[string]any{"device": "cpu", "sample_rate": 24000}})
	}))
	defer server.Close()
	r := New(context.Background(), Config{SpeechURL: server.URL, SpeechTimeoutMS: 10000, FFmpeg: encoder})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var output bytes.Buffer
	if err = r.SpeechMedia(ctx, map[string]any{"input": "fixture"}, &output); err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(output.Bytes(), []byte("OggS")) {
		t.Fatal("native media response is not an Ogg stream")
	}
	decode := exec.CommandContext(ctx, encoder, "-v", "error", "-i", "pipe:0", "-f", "s16le", "-ar", "24000", "-ac", "1", "pipe:1")
	decode.Stdin = bytes.NewReader(output.Bytes())
	decoded, err := decode.Output()
	if err != nil || len(decoded) != len(pcm) {
		t.Fatalf("speech duration/format changed: %d bytes, %v", len(decoded), err)
	}
	if submissions.Load() != 1 {
		t.Fatal("generation was repeated")
	}
	r.config.FFmpeg = filepath.Join(t.TempDir(), "missing-encoder")
	if err = r.SpeechMedia(ctx, map[string]any{"input": "fixture"}, &bytes.Buffer{}); err == nil {
		t.Fatal("missing encoder reported success")
	}
	if submissions.Load() != 1 {
		t.Fatal("missing encoder still started inference")
	}
}
