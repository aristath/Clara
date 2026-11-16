package domains

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Drive the current native invocation contract with its real retained effects.
// Results stay with the physical owner until the application receipt is saved.
func (f *audioFixture) tool(t *testing.T, name string, args *j.Object, session string) *j.Object {
	t.Helper()
	id := uuid()
	fields := j.New("callId", id, "executionCwd", f.h.root, "sessionId", session, "dispatch", true)
	return f.toolWithContext(t, name, args, fields)
}

func (f *audioFixture) toolWithContext(t *testing.T, name string, args, fields *j.Object) *j.Object {
	t.Helper()
	id := stringValue(fields.Get("callId"))
	accepted := []*j.Object{}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		reply := f.h.InvokeTool(t.Context(), "user-1", name, args, fields)
		next := objectValue(reply.Get("next"))
		if next == nil || next.Get("completed") != nil {
			if next != nil {
				ack := f.h.InvokeTool(t.Context(), "user-1", name, nil, j.New("callId", id, "next", next, "acknowledged", true))
				if ack.Get("acknowledged") != true {
					t.Fatal(string(j.Encode(ack)))
				}
			}
			for _, receipt := range accepted {
				if _, err := f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", receipt.Get("id"), "receipt", receipt.Get("receipt"))); err != nil {
					t.Fatal(err)
				}
			}
			return reply
		}
		fields.Set("next", next)
		fields.Del("outcome")
		if effect := objectValue(next.Get("effect")); effect != nil {
			physicalID := id + ":" + j.String(next.Get("effectIndex"))
			value, err := f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", physicalID, "input", j.New("operation", "tool-effect", "effect", effect, "job", j.New("id", id, "owner", j.New("userId", "user-1")))))
			if err != nil {
				t.Fatal(err)
			}
			for objectValue(value).Get("status") != "done" {
				if time.Now().After(deadline) {
					t.Fatal("audio tool effect did not settle", name)
				}
				time.Sleep(time.Millisecond)
				value, err = f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "status", "id", physicalID))
				if err != nil {
					t.Fatal(err)
				}
			}
			receipt := objectValue(value)
			accepted = append(accepted, receipt.Copy().Merge(j.New("id", physicalID)))
			outcome := j.New("result", receipt.Get("value"))
			if failure := objectValue(receipt.Get("failure")); failure != nil {
				outcome = failure.Without("message").Merge(j.New("error", failure.Get("message")))
			}
			fields.Set("outcome", outcome)
		}
	}
	t.Fatal("audio tool did not reach its retained result", name)
	return nil
}

func TestSpeechToolsPublishBeforePlaybackKeepFailedRecipesAndHonorExplicitStop(t *testing.T) {
	var f *audioFixture
	var streams atomic.Int64
	var unavailable atomic.Bool
	f = nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		if r.URL.Path == "/v1/audio/speech/prepare" {
			if unavailable.Load() {
				if err := os.WriteFile(filepath.Join(f.bin, "unavailable"), nil, 0600); err != nil {
					t.Error(err)
				}
			}
			jsonResponse(w, 200, j.New("input", input))
			return
		}
		streams.Add(1)
		rows, err := f.h.mediaRun(r.Context(), "user-1", "asset-list", media.Record{"limit": 100})
		if err != nil || len(values(orderedMedia(rows))) == 0 {
			t.Error("speech generated before its recipe was published", rows, err)
		}
		w.Header().Set("Content-Type", "application/x-ndjson")
		fmt.Fprint(w, "{\"type\":\"audio\",\"pcm\":\"AAAAAA==\"}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n")
	}))
	if reply := f.h.setting("user-1", "save-device", j.New("audioAutoPlay", true, "audioOutputDevices", []any{"jabra"})); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	unavailable.Store(true)
	failed := f.tool(t, "generate_speech", j.New("text", "Preserved despite disconnected output"), "")
	value := objectValue(failed.Get("result"))
	if failed.Has("error") || value.Get("ok") != false || objectValue(value.Get("data")).Get("played") != false || len(values(value.Get("attachments"))) != 1 || streams.Load() != 0 {
		t.Fatal("playback failure discarded its saved recipe or replayed generation", string(j.Encode(failed)), streams.Load())
	}
	unavailable.Store(false)
	if err := os.Remove(filepath.Join(f.bin, "unavailable")); err != nil {
		t.Fatal(err)
	}
	played := f.tool(t, "generate_speech", j.New("text", "Deliberate playback"), "")
	if played.Has("error") || objectValue(objectValue(played.Get("result")).Get("data")).Get("played") != true || streams.Load() != 1 {
		t.Fatal(string(j.Encode(played)), streams.Load())
	}
	_ = os.Remove(filepath.Join(f.bin, "player-started"))
	if err := os.WriteFile(filepath.Join(f.bin, "hold-playback"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	finished := make(chan *j.Object, 1)
	go func() { finished <- f.tool(t, "generate_speech", j.New("text", "Stop this clip"), "") }()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(f.bin, "player-started")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled native player did not start")
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := f.h.audioCall(t.Context(), "user-1", j.New("op", "stop-playback")); err != nil {
		t.Fatal(err)
	}
	select {
	case stopped := <-finished:
		result := objectValue(stopped.Get("result"))
		if result.Get("ok") != true || objectValue(result.Get("data")).Get("played") != false {
			t.Fatal("explicit Stop became failed or successful completed playback", string(j.Encode(stopped)))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("explicit Stop did not settle")
	}
}

func TestSpeechToolsPreserveControlsBatchesCloneOwnershipAndCompactChatRecipes(t *testing.T) {
	prepared, clones := []*j.Object{}, []*j.Object{}
	streams := 0
	failPreparation := 0
	f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input := j.New()
		if r.Method != "GET" {
			var err error
			input, err = body(r)
			if err != nil {
				t.Error(err)
				return
			}
		}
		switch r.URL.Path {
		case "/v1/audio/speech/prepare":
			prepared = append(prepared, input)
			if failPreparation == len(prepared) {
				http.Error(w, "Backend unavailable", 503)
				return
			}
			jsonResponse(w, 200, j.New("input", input.Copy().Merge(j.New("seed", 7))))
		case "/v1/voice-clone-prompt":
			clones = append(clones, input)
			jsonResponse(w, 200, j.New("format", "clara-qwen3-tts-clone-v1"))
		case "/v1/voices":
			jsonResponse(w, 200, j.New("voices", []any{"Serena"}))
		case "/v1/audio/speech/stream":
			streams++
			w.Header().Set("Content-Type", "application/x-ndjson")
			fmt.Fprintf(w, "{\"type\":\"audio\",\"pcm\":%q}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n", base64.StdEncoding.EncodeToString(make([]byte, 48000)))
		default:
			http.NotFound(w, r)
		}
	}))
	if reply := f.h.setting("user-1", "save-device", j.New("audioAutoPlay", false)); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	result := f.tool(t, "generate_speech", j.New("text", "Hello from this chat"), "chat")
	part := objectValue(values(objectValue(result.Get("result")).Get("attachments"))[0])
	if result.Has("error") || part.Get("transcript") != "Hello from this chat" || objectValue(part.Get("speech")).Get("mode") != "custom" {
		t.Fatal(string(j.Encode(result)))
	}
	assets, err := f.h.mediaRun(t.Context(), "user-1", "asset-list", media.Record{"limit": 100})
	if err != nil || len(values(orderedMedia(assets))) != 0 {
		t.Fatal("chat speech unexpectedly saved a media recipe", assets, err)
	}
	controls := j.New("text", "Controlled", "do_sample", "false", "top_k", "0", "top_p", .8, "temperature", .7, "repetition_penalty", 1.1, "max_new_tokens", 4096)
	if reply := f.tool(t, "generate_speech", controls, ""); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	last := prepared[len(prepared)-1]
	for _, key := range []string{"top_p", "temperature", "repetition_penalty", "max_new_tokens"} {
		if last.Get(key) != controls.Get(key) {
			t.Fatal("generation control lost", key, last.Get(key))
		}
	}
	if last.Get("top_k") != float64(0) || last.Get("do_sample") != false {
		t.Fatal("equivalent controls were not normalized", string(j.Encode(last)))
	}
	before := len(prepared)
	for _, args := range []*j.Object{j.New("text", ""), j.New("text", strings.Repeat("a", 2001)), j.New("text", "Hello", "mode", "unknown"), j.New("text", "Hello", "top_p", 0), j.New("text", "Hello", "top_p", 1.1), j.New("text", "Hello", "top_k", 1.5), j.New("text", "Hello", "max_new_tokens", 8193), j.New("text", "Hello", "do_sample", "unknown"), j.New("text", "Hello", "filename", "../bad.json"), j.New("text", "Hello", "instructions", strings.Repeat("x", 1001)), j.New("text", "Hello", "mode", "design", "voice", "Ryan"), j.New("text", "Hello", "mode", "clone")} {
		if reply := f.tool(t, "generate_speech", args, ""); !reply.Has("error") {
			t.Fatal("invalid speech input reached generation", string(j.Encode(args)), string(j.Encode(reply)))
		}
	}
	if len(prepared) != before {
		t.Fatal("invalid speech controls started preparation")
	}
	reference := filepath.Join(f.h.root, "reference.wav")
	if err := os.WriteFile(reference, []byte("ref"), 0600); err != nil {
		t.Fatal(err)
	}
	clone := f.tool(t, "create_speech_clone_prompt", j.New("reference_path", reference, "x_vector_only_mode", true), "")
	id := objectValue(objectValue(clone.Get("result")).Get("data")).Get("voice_clone_prompt")
	if clone.Has("error") || id == nil || len(clones) != 1 || clones[0].Get("reference_audio") != base64.StdEncoding.EncodeToString([]byte("ref")) {
		t.Fatal("clone reference or receipt was lost", string(j.Encode(clone)), clones)
	}
	if reply := f.tool(t, "generate_speech", j.New("text", "Reuse", "mode", "clone", "voice_clone_prompt", id), "chat"); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	last = prepared[len(prepared)-1]
	if last.Has("reference_audio") || objectValue(last.Get("voice_clone_prompt")).Get("format") != "clara-qwen3-tts-clone-v1" || len(clones) != 1 {
		t.Fatal("compact prompt reuse resubmitted reference audio", string(j.Encode(last)))
	}
	for _, args := range []*j.Object{j.New("text", "Hello", "mode", "clone", "voice_clone_prompt", "foreign"), j.New("text", "Hello", "mode", "clone", "voice_clone_prompt", id, "reference_path", reference)} {
		if reply := f.tool(t, "generate_speech", args, ""); !reply.Has("error") {
			t.Fatal("invalid clone ownership/combination admitted", string(j.Encode(reply)))
		}
	}
	if streams != 0 {
		t.Fatal("disabled automatic playback synthesized audio", streams)
	}
	recipePath := filepath.Join(f.h.root, "designed.json")
	if err := os.WriteFile(recipePath, j.Encode(j.New("text", "Reference", "mode", "design", "language", "English")), 0600); err != nil {
		t.Fatal(err)
	}
	if reply := f.tool(t, "generate_speech", j.New("text", "Cloned", "mode", "clone", "reference_path", recipePath, "reference_text", "Reference"), ""); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	wav := j.DecodeBase64(stringValue(clones[len(clones)-1].Get("reference_audio")))
	if len(wav) != 48044 || string(wav[:4]) != "RIFF" || streams != 1 {
		t.Fatal("designed reference was not bounded native WAV", len(wav), streams)
	}
	failPreparation = len(prepared) + 2
	batch := f.tool(t, "generate_speech", j.New("text", []any{"One", "Two"}, "voice", []any{"Serena", "Ryan"}, "filename", "batch.json"), "")
	value := objectValue(batch.Get("result"))
	if batch.Has("error") || len(values(value.Get("attachments"))) != 1 || !strings.Contains(stringValue(value.Get("text")), "Batch stopped after 1") {
		t.Fatal("completed batch clip lost", string(j.Encode(batch)))
	}
	if reply := f.tool(t, "generate_speech", j.New("text", []any{"One", "Two"}, "voice", []any{"Serena", "Ryan", "Aiden"}), ""); !reply.Has("error") {
		t.Fatal("mismatched batch was admitted")
	}
	voices := f.tool(t, "speech_voices", j.New(), "")
	if voices.Has("error") || !strings.Contains(stringValue(voices.Get("result")), `"Serena"`) {
		t.Fatal(string(j.Encode(voices)))
	}
	if streams != 1 {
		t.Fatal("automatic playback or batch preparation synthesized extra audio", streams)
	}
}
