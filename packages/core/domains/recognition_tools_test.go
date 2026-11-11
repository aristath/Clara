package domains

import (
	"encoding/binary"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRecognitionToolsAuthorizeSourcesBeforeInferenceAndRetainOptionsAndSegments(t *testing.T) {
	var requests atomic.Int64
	f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/asr" {
			jsonResponse(w, 200, j.New("ok", true, "model", "model", "models", j.New("repo", "fixture/model", "revision", "pinned"), "backend", "transformers", "device", "cpu", "chunk_seconds", 15, "languages", []any{"Greek", "English"}, "defaults", j.New("max_new_tokens", 1024, "context", "")))
			return
		}
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		if !strings.EqualFold(stringValue(input.Get("language")), "Greek") || input.Get("max_new_tokens") != float64(1024) || input.Get("context") != "Original context" {
			t.Error("recognition options changed", string(j.Encode(input.Without("audio"))))
		}
		requests.Add(1)
		jsonResponse(w, 200, j.New("transcript", "Καλημέρα", "language", "Greek", "durationMs", 1000, "transcriptionModel", "model", "transcriptionStatus", "complete", "segments", []any{j.New("startMs", 0, "endMs", 1000, "text", "Καλημέρα")}))
	}))
	wav := make([]byte, 44+32000)
	copy(wav, "RIFF")
	binary.LittleEndian.PutUint32(wav[4:], uint32(len(wav)-8))
	copy(wav[8:], "WAVEfmt ")
	binary.LittleEndian.PutUint32(wav[16:], 16)
	binary.LittleEndian.PutUint16(wav[20:], 1)
	binary.LittleEndian.PutUint16(wav[22:], 1)
	binary.LittleEndian.PutUint32(wav[24:], 16000)
	binary.LittleEndian.PutUint32(wav[28:], 32000)
	binary.LittleEndian.PutUint16(wav[32:], 2)
	binary.LittleEndian.PutUint16(wav[34:], 16)
	copy(wav[36:], "data")
	binary.LittleEndian.PutUint32(wav[40:], 32000)
	for i := 44; i < len(wav); i += 2 {
		binary.LittleEndian.PutUint16(wav[i:], 8192)
	}
	workspace := f.h.root
	if err := os.MkdirAll(workspace, 0700); err != nil {
		t.Fatal(err)
	}
	for file, data := range map[string][]byte{"audio.wav": wav, "note.txt": []byte("text")} {
		if err := os.WriteFile(filepath.Join(workspace, file), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	f.asset(t, "user-1", "owned", "audio/wav", wav)
	f.asset(t, "user-1", "image", "image/png", []byte("image"))
	f.asset(t, "user-2", "foreign", "audio/wav", wav)
	options := j.New("language", "greek", "max_new_tokens", "1024", "context", "Original context")
	for _, source := range []*j.Object{j.New("audio_path", "audio.wav"), j.New("asset_id", "owned")} {
		for range 2 {
			reply := f.tool(t, "transcribe_audio", source.Copy().Merge(options), "")
			result := objectValue(reply.Get("result"))
			data := objectValue(result.Get("data"))
			if reply.Has("error") || result.Get("ok") != true || result.Get("text") != "Καλημέρα" || data.Get("language") != "el" || len(values(data.Get("segments"))) != 1 {
				t.Fatal("native recognition lost transcript metadata", string(j.Encode(reply)))
			}
		}
	}
	before := requests.Load()
	for _, source := range []*j.Object{j.New(), j.New("asset_id", "owned", "audio_path", "audio.wav"), j.New("asset_id", "foreign"), j.New("asset_id", "image"), j.New("asset_id", "missing"), j.New("audio_path", "note.txt"), j.New("audio_path", "../user-2/audio.wav")} {
		reply := f.tool(t, "transcribe_audio", source, "")
		if !reply.Has("error") {
			t.Fatal("inaccessible or ambiguous source was admitted", string(j.Encode(reply)))
		}
	}
	if before == 0 || requests.Load() != before {
		t.Fatal("source rejection reached inference", before, requests.Load())
	}
}
