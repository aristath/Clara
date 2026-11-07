package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestSpeechReferenceWAVPreservesPredecessorAndBoundsNativePCM(t *testing.T) {
	const limit = 24000 * 2 * 30
	for _, size := range []int{4, limit, limit + 2} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			pcm := bytes.Repeat([]byte{1, 0, 2, 0}, (size+3)/4)[:size]
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
				calls.Add(1)
				if q.URL.Path != "/v1/audio/speech/stream" || q.Method != "POST" {
					t.Errorf("Unexpected request: %s %s", q.Method, q.URL.Path)
				}
				w.Header().Set("Content-Type", "application/x-ndjson")
				for offset := 0; offset < len(pcm); offset += 24000 {
					chunk := pcm[offset:min(len(pcm), offset+24000)]
					if _, err := fmt.Fprintf(w, "{\"type\":\"audio\",\"pcm\":\"%s\"}\n", base64.StdEncoding.EncodeToString(chunk)); err != nil {
						return
					}
				}
				fmt.Fprintln(w, `{"type":"done","metadata":{"device":"cpu","sample_rate":24000}}`)
			}))
			t.Cleanup(server.Close)
			runtime := New(context.Background(), Config{SpeechURL: server.URL, SpeechTimeoutMS: 10000})
			encoded, err := runtime.SpeechReferenceWAV(context.Background(), map[string]any{"input": "Reusable reference", "mode": "custom", "language": "English", "voice": "Fixture voice"})
			if calls.Load() != 1 {
				t.Fatal("Speech was resubmitted", calls.Load())
			}
			if size > limit {
				if err == nil || err.Error() != "Clone reference must be at most 30 seconds" || encoded != "" {
					t.Fatal("Oversized reference was accepted", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			wave, err := base64.StdEncoding.DecodeString(encoded)
			if err != nil {
				t.Fatal(err)
			}
			if len(wave) != len(pcm)+44 || !bytes.Equal(wave[44:], pcm) || string(wave[:4]) != "RIFF" || string(wave[8:16]) != "WAVEfmt " || string(wave[36:40]) != "data" || binary.LittleEndian.Uint32(wave[24:]) != 24000 || binary.LittleEndian.Uint16(wave[22:]) != 1 || binary.LittleEndian.Uint16(wave[34:]) != 16 || int(binary.LittleEndian.Uint32(wave[40:])) != len(pcm) {
				t.Fatal("WAV changed the captured PCM or format")
			}
			if size == 4 && encoded != "UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAAABAAIA" {
				t.Fatal("WAV differs from the actual TypeScript clone-reference capture", encoded)
			}
		})
	}
}
