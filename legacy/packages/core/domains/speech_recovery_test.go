package domains

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestSpeechPlaybackRetainsPreparedWordsAndCompletedClipsAcrossOwnerLoss(t *testing.T) {
	for _, mode := range []string{"clara", "phone", "batch"} {
		t.Run(mode, func(t *testing.T) {
			observe := nativeTestObservations()
			effect := func(_ context.Context, action, _ string, input any) (any, error) {
				if action != "domainObservations" {
					t.Fatal("speech continuation repeated a physical effect", action)
				}
				return observe(input), nil
			}
			h := New(t.TempDir(), contextApp(t), "user-1", effect)
			t.Cleanup(h.Close)
			if reply := h.setting("user-1", "save-device", j.New("audioAutoPlay", true)); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			fields := j.New("callId", "accepted-speech", "sessionId", "embedded-speech", "parentJobId", "original-parent")
			args := j.New("text", "Original words 🌿", "mode", "design", "voice_description", "Warm clarity", "output", mode)
			if mode == "batch" {
				args.Set("output", "clara")
				args.Set("text", []any{"Original words 🌿", "Second clip"})
			}
			first := invokeUntilCompleted(t, h, t.Context(), "user-1", "generate_speech", args, fields)
			if objectValue(objectValue(first.Get("next")).Get("effect")).Get("kind") != "speech-prepare" {
				t.Fatal(string(j.Encode(first)))
			}
			prepared := j.New("input", "Original words 🌿", "mode", "design", "language", "Greek", "voice_description", "Warm clarity")
			accepted := h.InvokeTool(t.Context(), "user-1", "generate_speech", nil, fields.Copy().Merge(j.New("next", first.Get("next"), "outcome", j.New("result", prepared))))
			if objectValue(accepted.Get("next")).Get("stage") != "speech-prepared" {
				t.Fatal(string(j.Encode(accepted)))
			}
			h.Close()
			h = New(h.root, h.appRoot, "user-1", effect)
			t.Cleanup(h.Close)
			playback := invokeUntilCompleted(t, h, t.Context(), "user-1", "generate_speech", j.New("text", "Do not replace accepted words"), fields)
			physical := objectValue(objectValue(playback.Get("next")).Get("effect"))
			kind := "speech-playback"
			if mode == "phone" {
				kind = "display-speech"
			}
			wantSpeech := j.New("text", "Original words 🌿", "mode", "design", "language", "Greek", "voice_description", "Warm clarity")
			if physical.Get("kind") != kind || !j.DeepEqual(physical.Get("speech"), wantSpeech) || !j.DeepEqual(physical.Get("controls"), j.New()) {
				t.Fatal("owner loss changed prepared playback", string(j.Encode(playback)))
			}
			metadata := j.New("finish_reason", "length", "played_ms", 1250)
			played := h.InvokeTool(t.Context(), "user-1", "generate_speech", nil, fields.Copy().Merge(j.New("next", playback.Get("next"), "outcome", j.New("result", metadata))))
			if objectValue(played.Get("next")).Get("stage") != "speech-played" {
				t.Fatal(string(j.Encode(played)))
			}
			var result *j.Object
			if mode == "batch" {
				second := invokeUntilCompleted(t, h, t.Context(), "user-1", "generate_speech", nil, fields)
				if objectValue(objectValue(objectValue(second.Get("next")).Get("effect")).Get("input")).Get("input") != "Second clip" {
					t.Fatal("batch lost pending clip", string(j.Encode(second)))
				}
				h.Close()
				h = New(h.root, h.appRoot, "user-1", effect)
				t.Cleanup(h.Close)
				failed := h.InvokeTool(t.Context(), "user-1", "generate_speech", nil, fields.Copy().Merge(j.New("outcome", j.New("error", "Controlled second preparation failure"))))
				result = objectValue(failed.Get("result"))
				if failed.Has("error") || !strings.Contains(stringValue(result.Get("text")), "Batch stopped after 1 completed clips") || !strings.Contains(stringValue(result.Get("text")), "do not regenerate the whole batch") {
					t.Fatal("batch lost accepted clip", string(j.Encode(failed)))
				}
			} else {
				path := filepath.Join(h.root, "shared/settings.json")
				if err := os.Rename(path, path+".held"); err != nil {
					t.Fatal(err)
				}
				h.Close()
				h = New(h.root, h.appRoot, "user-1", effect)
				t.Cleanup(h.Close)
				finished := invokeUntilCompleted(t, h, t.Context(), "user-1", "generate_speech", nil, fields)
				result = objectValue(finished.Get("result"))
				if finished.Has("error") || objectValue(result.Get("data")).Get("played") != true || !strings.Contains(stringValue(result.Get("text")), "The token budget was reached") {
					t.Fatal("accepted playback reread unavailable settings", string(j.Encode(finished)))
				}
				if err := os.Rename(path+".held", path); err != nil {
					t.Fatal(err)
				}
			}
			attachments := values(result.Get("attachments"))
			if result.Get("ok") != true || len(attachments) != 1 || objectValue(attachments[0]).Get("transcript") != "Original words 🌿" || !j.DeepEqual(objectValue(attachments[0]).Get("speech"), wantSpeech.Without("text")) {
				t.Fatal("accepted speech metadata changed", string(j.Encode(result)))
			}
			h.Close()
			h = New(h.root, h.appRoot, "user-1", effect)
			t.Cleanup(h.Close)
			replay := invokeUntilCompleted(t, h, t.Context(), "user-1", "generate_speech", j.New(), fields)
			if !j.DeepEqual(replay.Get("result"), result) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("completed speech was requested again", string(j.Encode(replay)))
			}
			ack := h.InvokeTool(t.Context(), "user-1", "generate_speech", nil, fields.Copy().Merge(j.New("acknowledged", true)))
			if ack.Get("acknowledged") != true {
				t.Fatal("speech result was not retired after caller publication", string(j.Encode(ack)))
			}
		})
	}
}

func TestSpeechClonePublicationKeepsAcceptedBytesAndOriginalJSONFailure(t *testing.T) {
	for _, invalid := range []bool{false, true} {
		t.Run(j.String(invalid), func(t *testing.T) {
			observe := nativeTestObservations()
			effect := func(_ context.Context, action, _ string, input any) (any, error) {
				if action != "domainObservations" {
					t.Fatal("clone repeated physical effect", action)
				}
				return observe(input), nil
			}
			h := New(t.TempDir(), contextApp(t), "user-1", effect)
			t.Cleanup(h.Close)
			path := filepath.Join(h.root, "reference.wav")
			data := []byte("RIFFfixtureWAVE")
			if invalid {
				path = filepath.Join(h.root, "invalid.json")
				data = []byte("not JSON")
			}
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			directory := filepath.Join(h.root, "users/user-1/assets")
			if !invalid {
				if _, err := h.media.Publish(directory, strings.NewReader("seed"), media.Record{"id": "seed", "filename": "seed.txt", "mimeType": "text/plain", "source": "tool"}, 1700000000000); err != nil {
					t.Fatal(err)
				}
				// Observe the existing catalogue before simulating its unavailability.
				if _, err := h.mediaRun(t.Context(), "user-1", "asset-list", media.Record{"limit": 100}); err != nil {
					t.Fatal(err)
				}
			}
			fields := j.New("callId", "accepted-clone")
			args := j.New("reference_path", path, "reference_text", "Exact reference")
			first := invokeUntilCompleted(t, h, t.Context(), "user-1", "create_speech_clone_prompt", args, fields)
			if invalid {
				problem := j.JSONSyntaxError("not JSON")
				if first.Get("error") != problem || first.Get("name") != "SyntaxError" {
					t.Fatal("clone lost original JSON diagnostic", string(j.Encode(first)))
				}
				h.Close()
				h = New(h.root, h.appRoot, "user-1", effect)
				t.Cleanup(h.Close)
				if err := os.WriteFile(path, []byte(`{"mode":"custom","language":"English","text":"Later edit"}`), 0600); err != nil {
					t.Fatal(err)
				}
				replay := invokeUntilCompleted(t, h, t.Context(), "user-1", "create_speech_clone_prompt", args, fields)
				if replay.Get("error") != problem || replay.Get("name") != "SyntaxError" || objectValue(replay.Get("next")).Get("effect") != nil {
					t.Fatal("repair overwrote accepted failure", string(j.Encode(replay)))
				}
				return
			}
			if objectValue(objectValue(first.Get("next")).Get("effect")).Get("kind") != "audio-request" {
				t.Fatal(string(j.Encode(first)))
			}
			bytes := []byte(`{"speaker":"accepted-once","embedding":[0.1,0.2]}`)
			accepted := h.InvokeTool(t.Context(), "user-1", "create_speech_clone_prompt", nil, fields.Copy().Merge(j.New("next", first.Get("next"), "outcome", j.New("result", base64.StdEncoding.EncodeToString(bytes)))))
			publishing := h.InvokeTool(t.Context(), "user-1", "create_speech_clone_prompt", nil, fields.Copy().Merge(j.New("next", accepted.Get("next"))))
			frame := objectValue(publishing.Get("next"))
			publication := objectValue(frame.Get("speechPublication"))
			if publication.Get("directory") != directory {
				t.Fatal("clone target changed", string(j.Encode(publication)))
			}
			id := stringValue(objectValue(publication.Get("options")).Get("id"))
			if frame.Get("stage") != "speech-publish" || id == "" {
				t.Fatal("clone did not retain prepared publication", string(j.Encode(publishing)))
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(directory, directory+".held"); err != nil {
				t.Fatal(err)
			}
			h.Close()
			h = New(h.root, h.appRoot, "user-1", effect)
			t.Cleanup(h.Close)
			// The native application restores the executor's global source guards
			// before dispatching a retained invocation to its replacement owner.
			if err := h.restoreObservations(t.Context()); err != nil {
				t.Fatal(err)
			}
			waiting := h.InvokeTool(t.Context(), "user-1", "create_speech_clone_prompt", nil, fields)
			if waiting.Get("error") == nil || objectValue(waiting.Get("next")).Get("stage") != "speech-publish" || objectValue(waiting.Get("next")).Get("effect") != nil {
				t.Fatal("unavailable publication repeated synthesis", string(j.Encode(waiting)))
			}
			if _, err := os.Stat(directory); !os.IsNotExist(err) {
				t.Fatal("unavailable catalogue recreated", err)
			}
			if err := os.Rename(directory+".held", directory); err != nil {
				t.Fatal(err)
			}
			result := invokeUntilCompleted(t, h, t.Context(), "user-1", "create_speech_clone_prompt", j.New(), fields)
			if result.Has("error") || objectValue(objectValue(result.Get("result")).Get("data")).Get("voice_clone_prompt") != id {
				t.Fatal("clone repair lost original publication", string(j.Encode(result)))
			}
			row, err := h.mediaRun(t.Context(), "user-1", "asset-path", media.Record{"id": id})
			if err != nil {
				t.Fatal(err)
			}
			saved, err := os.ReadFile(j.String(row))
			if err != nil || string(saved) != string(bytes) {
				t.Fatal("clone bytes changed", row, err)
			}
		})
	}
}
