package domains

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestDisplayAttentionKeepsAcceptedNoticeAcrossCoreReplacementAndNativeSpeechFailure(t *testing.T) {
	for _, failure := range []string{"", "prepare", "stream"} {
		t.Run("failure-"+failure, func(t *testing.T) {
			var preparations, streams atomic.Int64
			f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				input, err := body(r)
				if err != nil || input.Get("input") != "Chosen words" || input.Get("instructions") != "Warm" {
					t.Error("attention speech choices changed", input, err)
				}
				stage := "stream"
				if r.URL.Path == "/v1/audio/speech/prepare" {
					stage = "prepare"
					preparations.Add(1)
				} else {
					streams.Add(1)
				}
				if failure == stage {
					http.Error(w, "Original speech "+stage+" failure", 500)
				} else if stage == "prepare" {
					jsonResponse(w, 200, j.New("input", input))
				} else {
					w.Header().Set("Content-Type", "application/x-ndjson")
					io.WriteString(w, "{\"type\":\"audio\",\"pcm\":\"AAECAw==\"}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n")
				}
			}))
			phone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/audio" {
					data, err := io.ReadAll(r.Body)
					if err == nil && failure == "" && string(data) != string([]byte{0, 1, 2, 3}) {
						t.Error("phone PCM changed", data)
					}
				}
				jsonResponse(w, 200, j.New("online", true, "availability", "available"))
			}))
			defer phone.Close()
			if err := os.MkdirAll(filepath.Join(f.h.root, "shared"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(f.h.root, "shared/phone-display.json"), j.Encode(j.New("url", phone.URL, "token", "controlled-dedicated-token-long-enough")), 0600); err != nil {
				t.Fatal(err)
			}
			f.chat(t, "user-1", "public-chat")
			fields := j.New("callId", "accepted-attention", "executionCwd", f.h.root, "dispatch", true)
			args := j.New("message", "Chosen words", "instructions", "Warm", "speak", true, "light", false, "sound", false, "vibrate", true, "chat_id", "public-chat")
			prepared := invokeUntilCompleted(t, f.h, t.Context(), "user-1", "display_attention", args, fields)
			next := objectValue(prepared.Get("next"))
			request := objectValue(next.Get("effect"))
			cues := objectValue(request.Get("body"))
			if request.Get("kind") != "display-request" || request.Get("path") != "/attention" || cues.Get("message") != "Chosen words" || cues.Get("light") != false || cues.Get("sound") != false || cues.Get("vibrate") != true || !truthy(cues.Get("link_id")) {
				t.Fatal("attention cues or public link changed", string(j.Encode(prepared)))
			}
			status := j.New("online", true, "availability", "available", "attention", j.New("id", "original-attention", "acknowledged", false))
			accepted := f.h.InvokeTool(t.Context(), "user-1", "display_attention", nil, fields.Copy().Merge(j.New("next", next, "outcome", j.New("result", status))))
			if objectValue(accepted.Get("next")).Get("stage") != "display-attention-accepted" {
				t.Fatal("shown attention was not retained", string(j.Encode(accepted)))
			}
			// The provider receipt says attention was already shown. Replacing
			// Core before speech must never dispatch that request again.
			originalEffect := f.p.effect
			f.p.effect = func(ctx context.Context, action, user string, raw any) (any, error) {
				if action == "physicalLeaf" {
					t.Error("Core replacement repeated the accepted attention")
					return j.New("value", status), nil
				}
				return originalEffect(ctx, action, user, raw)
			}
			old := f.h
			old.Close()
			f.h = New(old.root, old.appRoot, "user-1", f.p.Call)
			result := f.toolWithContext(t, "display_attention", args, fields)
			if preparations.Load() != 1 || failure != "prepare" && streams.Load() != 1 {
				t.Fatal("attention speech was skipped or repeated", preparations.Load(), streams.Load())
			}
			if failure == "" {
				data := objectValue(objectValue(result.Get("result")).Get("data"))
				if result.Has("error") || objectValue(data.Get("speech")).Get("played") != true || objectValue(data.Get("attention")).Get("acknowledged") != false {
					t.Fatal("speech claimed attention acknowledgement or lost completion", string(j.Encode(result)))
				}
			} else if !strings.Contains(stringValue(result.Get("error")), "Attention was already shown, but speech failed.") || !strings.Contains(stringValue(result.Get("error")), "Original speech "+failure+" failure") {
				t.Fatal("speech failure discarded the shown attention", string(j.Encode(result)))
			}
		})
	}
}

func TestPhoneSpeechKeepsPCMNativeWaitsForPlaybackAndRejectsQuietWithoutGenerating(t *testing.T) {
	var generations atomic.Int64
	f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		generations.Add(1)
		w.Header().Set("Content-Type", "application/x-ndjson")
		io.WriteString(w, "{\"type\":\"audio\",\"pcm\":\"AAECAw==\"}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000,\"finish_reason\":\"stop\"}}\n")
	}))
	var quiet atomic.Bool
	received := make(chan []byte, 1)
	release := make(chan struct{})
	phone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer controlled-dedicated-token-long-enough" {
			t.Error("phone credential lost")
		}
		if r.URL.Path == "/status" {
			availability := "available"
			if quiet.Load() {
				availability = "quiet"
			}
			jsonResponse(w, 200, j.New("online", true, "availability", availability))
			return
		}
		if r.URL.Path != "/audio" || r.Header.Get("Content-Type") != "audio/L16" || r.Header.Get("X-Sample-Rate") != "24000" {
			t.Error("phone PCM contract changed", r.URL.Path, r.Header)
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		received <- data
		select {
		case <-release:
			jsonResponse(w, 200, j.New("ok", true))
		case <-r.Context().Done():
		}
	}))
	defer phone.Close()
	if err := os.MkdirAll(filepath.Join(f.h.root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.h.root, "shared/phone-display.json"), j.Encode(j.New("url", phone.URL, "token", "controlled-dedicated-token-long-enough")), 0600); err != nil {
		t.Fatal(err)
	}
	config, err := f.h.audioConfig()
	if err != nil {
		t.Fatal(err)
	}
	effect := j.New("kind", "display-speech", "config", config, "speech", j.New("text", "Hello", "mode", "custom", "language", "English"))
	quiet.Store(true)
	if result := f.p.displaySpeech(t.Context(), effect); !result.Has("failure") || generations.Load() != 0 {
		t.Fatal("Quiet generated or played speech", string(j.Encode(result)))
	}
	quiet.Store(false)
	finished := make(chan *j.Object, 1)
	go func() { finished <- f.p.displaySpeech(t.Context(), effect) }()
	select {
	case pcm := <-received:
		if string(pcm) != string([]byte{0, 1, 2, 3}) {
			t.Fatal("PCM was changed", pcm)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("native audio did not reach phone")
	}
	select {
	case <-finished:
		t.Fatal("phone speech returned before playback completed")
	default:
	}
	close(release)
	select {
	case result := <-finished:
		if result.Has("failure") || objectValue(result.Get("value")).Get("output") != "phone" || objectValue(result.Get("value")).Get("finish_reason") != "stop" {
			t.Fatal(string(j.Encode(result)))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("phone completion was lost")
	}
	if generations.Load() != 1 || f.p.audio.ActiveStreams() != 0 {
		t.Fatal("phone speech replayed or retained a stream")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if result := f.p.displaySpeech(ctx, effect); !result.Has("failure") || generations.Load() != 1 {
		t.Fatal("cancelled phone request started generation")
	}
}
