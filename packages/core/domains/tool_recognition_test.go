package domains

import (
	"os"
	"slices"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRecognitionToolsMatchActualTypeScript(t *testing.T) {
	bytes, err := os.ReadFile("testdata/speech-tools-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(bytes)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	count := 0
	for _, value := range values(fixture.Get("captures")) {
		row := objectValue(value)
		name := stringValue(row.Get("name"))
		if !slices.Contains([]string{"speech_inputs", "transcribe_audio", "listen_to_speech"}, name) {
			continue
		}
		count++
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			h, q, ctx := newSpeechToolFixture(t, fixture, row)
			reply := h.beginAudioTool(ctx, q)
			calls := []any{}
			for range 16 {
				frame := objectValue(reply.Get("next"))
				if frame.Get("completed") != nil {
					break
				}
				if reply.Get("error") != nil {
					t.Fatal("Unexpected pending failure", string(j.Encode(reply)))
				}
				fields := j.New("next", frame)
				if effect := objectValue(frame.Get("effect")); effect != nil {
					transcript := any("Exact transcript 🌿")
					if row.Has("transcript") {
						transcript = row.Get("transcript")
					}
					rawTranscript := j.New("transcript", transcript, "language", "English")
					var outcome *j.Object
					if effect.Get("kind") == "audio-capture" {
						calls = append(calls, j.New("method", "captureAudio", "seconds", effect.Get("seconds"), "options", effect.Get("options")))
						recording := j.New("asset", j.New("id", "recorded", "filename", "microphone.wav"), "microphone", "Fixture microphone", "transcript", rawTranscript, "error", nil)
						if row.Get("recognitionFailure") == true {
							recording.Merge(j.New("transcript", nil, "error", "Controlled recognition failed"))
						}
						outcome = j.New("result", recording)
					} else if effect.Get("kind") == "audio-request" {
						request := objectValue(effect.Get("request"))
						if request.Get("op") == "inputs" {
							calls = append(calls, j.New("method", "audioInputs"))
							outcome = j.New("result", j.New("inputs", []any{j.New("id", "fixture-microphone", "name", "Fixture microphone")}))
						} else {
							calls = append(calls, j.New("method", "audioRequest", "op", request.Get("op"), "fields", request.Without("op")))
							switch request.Get("op") {
							case "recognition-status":
								outcome = j.New("result", j.New("ok", true, "model", "fixture-asr", "languages", []any{"English", "Greek"}, "defaults", j.New("max_new_tokens", float64(128))))
							case "transcribe-file":
								rawTranscript.Set("durationSeconds", 1.25)
								outcome = j.New("result", rawTranscript)
								if row.Get("recognitionFailure") == true {
									outcome = j.New("error", "Controlled recognition failed")
								}
							default:
								t.Fatal("Unexpected audio request", string(j.Encode(effect)))
							}
						}
					} else {
						t.Fatal("Unexpected physical boundary", string(j.Encode(effect)))
					}
					fields.Set("outcome", outcome)
				}
				reply = h.InvokeTool(ctx, "user-1", name, nil, fields)
			}
			if objectValue(reply.Get("next")).Get("completed") == nil {
				t.Fatal("Callback did not finish", string(j.Encode(reply)))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			normalized, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(actual)), h.root, "$ROOT")))
			if err != nil || !j.DeepEqual(normalized, row.Get("expected")) {
				t.Fatalf("Native %s\npredecessor %s (%v)", j.Encode(normalized), j.Encode(row.Get("expected")), err)
			}
			// Already-cancelled calls can stop before harmless capability reads.
			// Every admitted physical request still matches the captured boundary.
			if row.Get("aborted") != true {
				normalized, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(calls)), h.root, "$ROOT")))
				if err != nil || !j.DeepEqual(normalized, row.Get("calls")) {
					t.Fatalf("Native calls %s\npredecessor %s", j.Encode(normalized), j.Encode(row.Get("calls")))
				}
			}
		})
	}
	if count != 52 {
		t.Fatalf("Recognition capture coverage changed: %d", count)
	}
}
