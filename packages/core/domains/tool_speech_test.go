package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func newSpeechToolFixture(t *testing.T, fixture, row *j.Object) (*Handler, *j.Object, context.Context) {
	t.Helper()
	root := t.TempDir()
	for _, folder := range []string{"users/user-1/assets", "speech-tool-sources/directory"} {
		if err := os.MkdirAll(filepath.Join(root, folder), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for field, folder := range map[string]string{"seedFiles": "users/user-1/assets", "sources": "speech-tool-sources"} {
		files := objectValue(fixture.Get(field))
		for _, name := range files.Keys() {
			bytes, err := base64.StdEncoding.DecodeString(stringValue(files.Get(name)))
			if err != nil {
				t.Fatal(err)
			}
			if strings.HasSuffix(name, ".meta.json") {
				bytes = []byte(strings.ReplaceAll(string(bytes), "$ROOT", root))
			}
			if err := os.WriteFile(filepath.Join(root, folder, name), bytes, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	oversized := filepath.Join(root, "speech-tool-sources/oversized.wav")
	if err := os.WriteFile(oversized, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(oversized, 10*1024*1024+1); err != nil {
		t.Fatal(err)
	}
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	t.Cleanup(h.Close)
	if reply := h.setting("user-1", "save-device", j.New("audioInputDevices", []any{"fixture-microphone"}, "audioAutoPlay", row.Get("autoPlay") != false)); reply.Get("error") != nil {
		t.Fatal(string(j.Encode(reply)))
	}
	args, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(row.Get("args"))), "$ROOT", root)))
	if err != nil {
		t.Fatal(err)
	}
	name := stringValue(row.Get("name"))
	if row.Get("mode") == "registry" {
		normalized := h.toolRegistry(j.New("op", "prepare", "name", name, "args", args, "user", "user-1"))
		if normalized.Get("error") != nil {
			t.Fatal(string(j.Encode(normalized)))
		}
		args = normalized.Get("result")
	}
	ctx, cancel := context.WithCancelCause(context.Background())
	t.Cleanup(func() { cancel(nil) })
	if row.Get("aborted") == true {
		cancel(errors.New("Controlled cancellation"))
	}
	q := j.New("op", name, "args", args, "context", row.Get("context"), "now", fixture.Get("now"), "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", name))
	return h, q, ctx
}

func TestSpeechToolsMatchActualTypeScriptAndCanonicalFiles(t *testing.T) {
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
		if !slices.Contains([]string{"speech_voices", "generate_speech", "create_speech_clone_prompt"}, name) {
			continue
		}
		count++
		t.Run(stringValue(row.Get("label")), func(t *testing.T) {
			h, q, ctx := newSpeechToolFixture(t, fixture, row)
			reply := h.beginSpeechTool(ctx, q)
			calls := []any{}
			preparedCount, playedCount := 0, 0
			for range 100 {
				frame := objectValue(reply.Get("next"))
				if frame.Get("completed") != nil {
					break
				}
				if reply.Get("error") != nil {
					t.Fatal("Unexpected storage wait", string(j.Encode(reply)))
				}
				fields := j.New("next", frame)
				if effect := objectValue(frame.Get("effect")); effect != nil {
					var outcome *j.Object
					switch effect.Get("kind") {
					case "speech-prepare":
						preparedCount++
						input := objectValue(effect.Get("input"))
						calls = append(calls, j.New("method", "audioRequest", "op", "prepare-speech", "fields", j.New("input", input)))
						prepared := input.Copy()
						if prepared.Get("mode") == "custom" {
							if !truthy(prepared.Get("voice")) {
								prepared.Set("voice", "Fixture voice")
							}
						} else {
							prepared.Del("voice")
						}
						outcome = j.New("result", prepared)
						if row.Get("prepareFailureAt") == float64(preparedCount) {
							outcome = j.New("error", "Controlled voice preparation failed")
						}
					case "speech-playback", "display-speech":
						playedCount++
						method := "playSpeech"
						if effect.Get("kind") == "display-speech" {
							method = "playSpeechOnDisplay"
						}
						calls = append(calls, j.New("method", method, "speech", effect.Get("speech"), "controls", effect.Get("controls")))
						reason := row.Get("finishReason")
						if reason == nil {
							reason = "stop"
						}
						outcome = j.New("result", j.New("finish_reason", reason, "played_ms", float64(1250)))
						if row.Get("playFailureAt") == float64(playedCount) {
							message := row.Get("playError")
							if message == nil {
								message = "Controlled playback failure"
							}
							outcome = j.New("error", message)
						}
					case "audio-request":
						request := objectValue(effect.Get("request"))
						if request.Get("op") == "speech-reference-wav" {
							calls = append(calls, j.New("method", "speechAudio", "input", request.Get("input")))
							// The captured clone request contains the actual preceding WAV.
							// Its native encoder has a separate stream/limit regression test.
							for _, call := range values(row.Get("calls")) {
								call := objectValue(call)
								if call.Get("method") == "audioRequest" && call.Get("op") == "clone-prompt" {
									outcome = j.New("result", objectValue(objectValue(call.Get("fields")).Get("input")).Get("reference_audio"))
									break
								}
							}
						} else {
							calls = append(calls, j.New("method", "audioRequest", "op", request.Get("op"), "fields", request.Without("op")))
							switch request.Get("op") {
							case "speech-voices":
								outcome = j.New("result", j.New("voices", []any{"Fixture voice"}, "languages", []any{"English", "Greek"}))
							case "clone-prompt":
								outcome = j.New("result", base64.StdEncoding.EncodeToString([]byte(`{"speaker":"fixture","embedding":[0.25,0.5]}`)))
							default:
								t.Fatal("Unexpected audio operation", string(j.Encode(effect)))
							}
						}
					case "json-error":
						expectedSource := "{unclosed"
						if strings.HasSuffix(stringValue(objectValue(q.Get("args")).Get("reference_path")), "invalid.json") {
							expectedSource = "not JSON"
						}
						if effect.Get("text") != expectedSource {
							t.Fatal("JSON diagnostic did not retain the original invalid input", string(j.Encode(effect)))
						}
						outcome = j.New("result", objectValue(row.Get("expected")).Get("error"))
					default:
						t.Fatal("Unexpected physical effect", string(j.Encode(effect)))
					}
					if outcome == nil {
						t.Fatal("Missing controlled raw effect output", string(j.Encode(effect)))
					}
					fields.Set("outcome", outcome)
				}
				reply = h.InvokeTool(ctx, "user-1", name, nil, fields)
			}
			if objectValue(reply.Get("next")).Get("completed") == nil {
				t.Fatal("Callback did not complete", string(j.Encode(reply)))
			}
			actual := j.New("result", reply.Get("result"))
			if reply.Get("error") != nil {
				actual = j.New("error", reply.Get("error"))
			}
			ids := map[string]string{}
			expected := objectValue(row.Get("expected"))
			originalResult, nativeResult := objectValue(expected.Get("result")), objectValue(reply.Get("result"))
			if name == "create_speech_clone_prompt" && expected.Get("error") == nil {
				ids[stringValue(objectValue(originalResult.Get("data")).Get("voice_clone_prompt"))] = stringValue(objectValue(nativeResult.Get("data")).Get("voice_clone_prompt"))
			} else if expected.Get("error") == nil && name == "generate_speech" {
				original, native := values(originalResult.Get("attachments")), values(nativeResult.Get("attachments"))
				if len(original) != len(native) {
					t.Fatalf("Attachment count %d != %d: %s", len(native), len(original), j.Encode(reply))
				}
				for index := range original {
					ids[stringValue(objectValue(original[index]).Get("assetId"))] = stringValue(objectValue(native[index]).Get("assetId"))
				}
			}
			expectedJSON := string(j.Encode(expected))
			for original, native := range ids {
				if original == "" || native == "" {
					t.Fatal("Publication identity was absent", string(j.Encode(reply)))
				}
				expectedJSON = strings.ReplaceAll(expectedJSON, original, native)
			}
			expectedValue, err := j.Decode([]byte(expectedJSON))
			if err != nil {
				t.Fatal(err)
			}
			normalized, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(actual)), h.root, "$ROOT")))
			if err != nil || !j.DeepEqual(normalized, expectedValue) {
				t.Fatalf("Native %s\npredecessor %s", j.Encode(normalized), j.Encode(expectedValue))
			}
			if row.Get("aborted") != true {
				normalized, err := j.Decode([]byte(strings.ReplaceAll(string(j.Encode(calls)), h.root, "$ROOT")))
				if err != nil || !j.DeepEqual(normalized, row.Get("calls")) {
					t.Fatalf("Native requests %s\npredecessor %s", j.Encode(normalized), j.Encode(row.Get("calls")))
				}
			}
			nativeFiles := j.New()
			directory := filepath.Join(h.root, "users/user-1/assets")
			entries, err := os.ReadDir(directory)
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range entries {
				if objectValue(fixture.Get("seedFiles")).Has(entry.Name()) {
					continue
				}
				data, err := os.ReadFile(filepath.Join(directory, entry.Name()))
				if err != nil {
					t.Fatal(err)
				}
				if strings.HasSuffix(entry.Name(), ".meta.json") {
					data = []byte(strings.ReplaceAll(string(data), h.root, "$ROOT"))
				}
				nativeFiles.Set(entry.Name(), base64.StdEncoding.EncodeToString(data))
			}
			expectedFiles := j.New()
			originalFiles := objectValue(row.Get("created"))
			for _, name := range originalFiles.Keys() {
				data, err := base64.StdEncoding.DecodeString(stringValue(originalFiles.Get(name)))
				if err != nil {
					t.Fatal(err)
				}
				for original, native := range ids {
					name = strings.ReplaceAll(name, original, native)
					if strings.HasSuffix(name, ".meta.json") {
						data = []byte(strings.ReplaceAll(string(data), original, native))
					}
				}
				expectedFiles.Set(name, base64.StdEncoding.EncodeToString(data))
			}
			if !j.DeepEqual(nativeFiles, expectedFiles) {
				t.Fatalf("Native files %s\npredecessor %s", j.Encode(nativeFiles), j.Encode(expectedFiles))
			}
		})
	}
	if count != 124 {
		t.Fatalf("Speech capture coverage changed: %d", count)
	}
}
