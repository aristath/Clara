package domains

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func nativeDisplayHTTPFixture(t *testing.T, phone http.Handler) *audioFixture {
	t.Helper()
	f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("display control or safe gallery requested inference")
		http.Error(w, "unexpected inference", 500)
	}))
	server := httptest.NewServer(phone)
	t.Cleanup(server.Close)
	if err := os.MkdirAll(filepath.Join(f.h.root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.h.root, "shared/phone-display.json"), j.Encode(j.New("url", server.URL, "token", "controlled-native-display-token-32-bytes-long")), 0600); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestNativeDisplayRejectsUnsafeConfigurationAndCommandsBeforeSending(t *testing.T) {
	f := nativeDisplayHTTPFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("Invalid display request reached phone") }))
	for _, address := range []string{"file:///private", "http://user:password@phone", "http://phone?query", "http://phone/#fragment"} {
		if err := os.WriteFile(filepath.Join(f.h.root, "shared/phone-display.json"), j.Encode(j.New("url", address, "token", "controlled-native-display-token-32-bytes-long")), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := readDisplayConfiguration(f.h.root); err == nil {
			t.Fatal("Unsafe display URL accepted", address)
		}
	}
	for _, args := range []*j.Object{j.New("mode", "shell"), j.New("brightness", -1), j.New("loop", false), j.New("expression", "invented")} {
		if response := f.request(t, "POST", "/api/display", "user-1", args.Copy().Merge(j.New("action", "display"))); response.Code != 400 {
			t.Fatal("Invalid command admitted", args, response.Code)
		}
	}
	if response := f.request(t, "POST", "/api/display", "user-1", j.New("action", "attention", "speak", "true")); response.Code != 400 {
		t.Fatal(response.Code)
	}
}

func TestPhoneOpenRequiresCurrentLinkAndPublicConversationAndPreservesStorageFailure(t *testing.T) {
	f := nativeDisplayHTTPFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("Opening a conversation sent a phone action") }))
	for _, item := range []struct {
		id   string
		meta *j.Object
	}{
		{"public", j.New()}, {"private", j.New("privacy", j.New("private", true))}, {"system", j.New("system", true)},
	} {
		if _, err := conversations.Write(filepath.Join(f.h.root, "users/user-1/chats"), thoughtChat(item.id, item.meta, []any{}), true, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(f.h.root, "shared/phone-display-link.json")
	request := func(link, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/display/open", bytes.NewReader(j.Encode(j.New("link_id", link, "url", "https://untrusted.example/", "id", "private"))))
		r.Header.Set("Authorization", token)
		w := httptest.NewRecorder()
		f.h.Serve(w, r, "user-1", false)
		return w
	}
	token := "Bearer controlled-native-display-token-32-bytes-long"
	if w := request("approved", ""); w.Code != 401 {
		t.Fatal(w.Code, w.Body.String())
	}
	writeLink := func(id string) {
		t.Helper()
		if err := os.WriteFile(path, j.Encode(j.New("link", "approved", "id", id)), 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeLink("public")
	if w := request("stale", token); w.Code != 409 {
		t.Fatal(w.Code, w.Body.String())
	}
	for _, id := range []string{"private", "system", "missing"} {
		writeLink(id)
		if w := request("approved", token); w.Code != 404 {
			t.Fatal(id, w.Code, w.Body.String())
		}
	}
	writeLink("public")
	if reply := f.h.publicDisplayChat("public"); reply != nil {
		t.Fatal(reply)
	}
	// The controlled process provider accepts the launch, without opening the
	// workstation browser. The phone cannot supply another URL or conversation.
	var launch *j.Object
	physical := f.h.effect
	f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "jobProvider" && q.Get("command") == "start" {
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			if effect.Get("kind") == "display-open" {
				launch = effect.Copy()
				return j.New("status", "done", "host", q.Get("host"), "receipt", "controlled-browser-request", "value", j.New("ok", true)), nil
			}
		}
		return physical(ctx, action, user, args)
	}
	if w := request("approved", token); w.Code != 200 || launch.Get("chatId") != "public" || launch.Get("linkId") != "approved" || launch.Has("url") || launch.Get("appRoot") != f.h.appRoot {
		t.Fatal("Phone changed browser target", w.Code, w.Body.String(), launch)
	}
	f.h.effect = physical
	directory := filepath.Join(f.h.root, "users/user-1/chats")
	if err := os.Rename(directory, directory+"-original"); err != nil {
		t.Fatal(err)
	}
	if w := request("approved", token); w.Code != 503 {
		t.Fatal("Unavailable conversation became absent", w.Code, w.Body.String())
	}
	if err := os.Rename(directory+"-original", directory); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(f.h.root, "shared"), filepath.Join(f.h.root, "shared-original")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(f.h.root, "shared"), 0700); err != nil {
		t.Fatal(err)
	}
	// Keep a valid token in the substituted tree: its source guard must still win.
	if err := os.WriteFile(filepath.Join(f.h.root, "shared/phone-display.json"), j.Encode(j.New("url", "http://127.0.0.1:1", "token", "controlled-native-display-token-32-bytes-long")), 0600); err != nil {
		t.Fatal(err)
	}
	if w := request("approved", token); w.Code != 503 {
		t.Fatal("Replaced shared source accepted", w.Code, w.Body.String())
	}
}

func TestNativeAttentionSpeechUsesPreparedInputAndDirectPCMAndReportsPartialFailure(t *testing.T) {
	for _, failed := range []bool{false, true} {
		t.Run(map[bool]string{false: "speech", true: "prepare-failure"}[failed], func(t *testing.T) {
			var prepared, generated, cues, played atomic.Int32
			f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/audio/speech/prepare":
					prepared.Add(1)
					input, err := body(r)
					if err != nil {
						t.Error(err)
					}
					if input.Get("input") != "Visible words" || input.Get("instructions") != "Warm" {
						t.Error("Speech preparation changed", input)
					}
					if failed {
						http.Error(w, "Controlled preparation failure", 503)
						return
					}
					jsonResponse(w, 200, j.New("input", input))
				case "/v1/audio/speech/stream":
					generated.Add(1)
					w.Header().Set("Content-Type", "application/x-ndjson")
					io.WriteString(w, "{\"type\":\"audio\",\"pcm\":\"AAAAAA==\"}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n")
				default:
					t.Error("Unexpected speech endpoint", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			phone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/attention":
					cues.Add(1)
				case "/audio":
					played.Add(1)
					pcm, _ := io.ReadAll(r.Body)
					if len(pcm) != 4 || r.Header.Get("Content-Type") != "audio/L16" || r.Header.Get("X-Sample-Rate") != "24000" {
						t.Error("PCM transport changed", pcm, r.Header)
					}
				case "/status":
				default:
					t.Error("Unexpected phone endpoint", r.URL.Path)
				}
				jsonResponse(w, 200, j.New("online", true, "availability", "available", "attention", j.New("id", "shown", "acknowledged", false)))
			}))
			defer phone.Close()
			if err := os.MkdirAll(filepath.Join(f.h.root, "shared"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(f.h.root, "shared/phone-display.json"), j.Encode(j.New("url", phone.URL, "token", "controlled-native-display-token-32-bytes-long")), 0600); err != nil {
				t.Fatal(err)
			}
			response := f.request(t, "POST", "/api/display", "user-1", j.New("action", "attention", "message", "Visible words", "speak", true, "instructions", "Warm"))
			if prepared.Load() != 1 || cues.Load() != 1 {
				t.Fatal("Attention or preparation repeated", prepared.Load(), cues.Load())
			}
			if failed {
				if response.Code != 400 || !strings.Contains(response.Body.String(), "Attention was already shown") || generated.Load() != 0 || played.Load() != 0 {
					t.Fatal(response.Code, response.Body.String(), generated.Load(), played.Load())
				}
			} else if response.Code != 200 || !strings.Contains(response.Body.String(), `"played":true`) || generated.Load() != 1 || played.Load() != 1 {
				t.Fatal(response.Code, response.Body.String(), generated.Load(), played.Load())
			}
		})
	}
}

func TestNativeDisplayHTTPControlsUseTheRetainedOwnerWithoutNode(t *testing.T) {
	var cues atomic.Int32
	f := nativeDisplayHTTPFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer controlled-native-display-token-32-bytes-long" {
			t.Error("phone lost authentication")
		}
		if r.URL.Path == "/attention" {
			cues.Add(1)
			data, _ := io.ReadAll(r.Body)
			if strings.Contains(string(data), "private") || !strings.Contains(string(data), "Visible cue") {
				t.Error("phone cue changed", string(data))
			}
		}
		jsonResponse(w, 200, j.New("online", true, "mode", "text", "availability", "quiet", "attention", j.New("id", "shown", "acknowledged", false)))
	}))
	status := f.request(t, "GET", "/api/display", "user-1", nil)
	if status.Code != 200 || !strings.Contains(status.Body.String(), `"online":true`) {
		t.Fatal(status.Code, status.Body.String())
	}
	attention := f.request(t, "POST", "/api/display", "user-1", j.New("action", "attention", "message", "Visible cue", "speak", true))
	if attention.Code != 200 || cues.Load() != 1 || !strings.Contains(attention.Body.String(), `"acknowledged":false`) {
		t.Fatal(attention.Code, attention.Body.String(), cues.Load())
	}
	if f.p.audio.Initialized() {
		t.Fatal("Quiet attention initialized speech")
	}
	invalid := f.request(t, "POST", "/api/display", "user-1", j.New("action", "display", "unknown", true))
	if invalid.Code != 400 {
		t.Fatal("invalid display property accepted", invalid.Code, invalid.Body.String())
	}
	f.h.executionDraining.Store(true)
	blocked := f.request(t, "POST", "/api/display", "user-1", j.New("action", "attention", "message", "later"))
	if blocked.Code != 503 || cues.Load() != 1 {
		t.Fatal("drain admitted another cue", blocked.Code, cues.Load())
	}
	if response := f.request(t, "GET", "/api/display", "user-1", nil); response.Code != 200 {
		t.Fatal("drain blocked read-only status", response.Code)
	}
}

func TestNativePhoneGalleryChecksTokenProfileCurrentMembershipAndRanges(t *testing.T) {
	f := nativeDisplayHTTPFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("gallery read attempted a phone action") }))
	publish := func(user, id, source, mime string, created float64, provenance media.Record) {
		t.Helper()
		record := media.Record{"id": id, "filename": id + ".png", "mimeType": mime, "source": source, "buffer": true}
		if provenance != nil {
			record["provenance"] = provenance
		}
		if _, err := f.h.media.Publish(filepath.Join(f.h.root, "users", user, "assets"), bytes.NewBufferString("original pixels"), record, created); err != nil {
			t.Fatal(err)
		}
	}
	for i, id := range []string{"old", "one", "two", "three", "four", "newest"} {
		publish("user-1", id, "generated", "image/png", float64(i+1), nil)
	}
	publish("user-1", "uploaded", "upload", "image/png", 101, nil)
	publish("user-1", "video", "generated", "video/mp4", 102, nil)
	publish("user-2", "foreign", "generated", "image/png", 103, nil)
	publish("clara", "shared", "tool", "image/png", 104, media.Record{"tool": "generate_image"})
	request := func(path, token, ranges string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Authorization", token)
		if ranges != "" {
			r.Header.Set("Range", ranges)
		}
		w := httptest.NewRecorder()
		if !f.h.Serve(w, r, "user-2", false) {
			t.Fatal("gallery remained legacy")
		}
		return w
	}
	if denied := request("/api/display/gallery", "Bearer wrong", ""); denied.Code != 401 {
		t.Fatal("wrong phone credential admitted", denied.Code)
	}
	token := "Bearer controlled-native-display-token-32-bytes-long"
	listed := request("/api/display/gallery", token, "")
	if listed.Code != 200 {
		t.Fatal(listed.Code, listed.Body.String())
	}
	decoded, err := j.Decode(listed.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	items := values(objectValue(decoded).Get("items"))
	if len(items) != 5 || objectValue(items[0]).Get("id") != "shared" || listed.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("gallery selection changed", listed.Body.String())
	}
	for _, id := range []string{"uploaded", "video", "foreign", "old", "one"} {
		if file := request("/api/display/gallery?asset_id="+id, token, ""); file.Code != 404 {
			t.Fatal("ineligible or stale image admitted", id, file.Code)
		}
	}
	streamed := request("/api/display/gallery?asset_id=shared", token, "bytes=0-3")
	if streamed.Code != 206 || streamed.Body.String() != "orig" {
		t.Fatal("gallery range changed", streamed.Code, streamed.Body.String())
	}
}
