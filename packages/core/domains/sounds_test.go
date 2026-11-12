package domains

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The application runs with Node absent and all physical/provider endpoints
// controlled. The native audio-host tests separately exercise the real DSP.
func nativeSoundFixture(t *testing.T) *audioFixture {
	t.Helper()
	f := nativeAudioFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("sample playback requested inference") }))
	repo, _ := filepath.Abs("../../..")
	directory := filepath.Join(f.h.appRoot, "data/female-sounds/expressions")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	for _, filename := range []string{"v1-laugh-short-01.opus", "v1-laugh-short-02.opus"} {
		data, err := os.ReadFile(filepath.Join(repo, "data/female-sounds/expressions", filename))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, filename), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("/usr/bin/ffmpeg", filepath.Join(f.bin, "ffmpeg")); err != nil {
		t.Fatal(err)
	}
	player := `#!/usr/bin/python3
import json,pathlib,sys,time
root=pathlib.Path(__file__).parent
with (root/'breathing-starts').open('a') as output:output.write(json.dumps(sys.argv[1:])+'\n')
while (root/'hold-breathing-start').exists():time.sleep(.005)
print('{"ready":true}',flush=True)
for line in sys.stdin:
 with (root/'breathing-controls').open('a') as output:output.write(line)
 if 'fadeOutMilliseconds' in json.loads(line):break
`
	if err := os.WriteFile(filepath.Join(f.bin, "python3"), []byte(player), 0700); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(repo, "packages/sounds/testdata/catalog-inputs.json"))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	catalog := objectValue(objectValue(decoded).Get("io")).Get("input")
	response := f.request(t, "PUT", "/api/audio/sounds", "user-1", objectValue(catalog))
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	return f
}

func soundStatus(t *testing.T, f *audioFixture, user string) *j.Object {
	t.Helper()
	response := f.request(t, "GET", "/api/audio/breathing", user, nil)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	decoded, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	return objectValue(objectValue(decoded).Get("status"))
}
func soundSettings(t *testing.T, f *audioFixture, user, filename string, observed float64, force bool, accepted any) {
	t.Helper()
	config, err := f.h.audioConfig()
	if err != nil {
		t.Fatal(err)
	}
	if err := f.p.configureSoundSettings(t.Context(), user, j.New("config", config, "settings", j.New("defaultBreathingPreset", filename, "audioOutputDevices", []any{"jabra"}, "breathingVolume", float64(.25), "speechVolume", float64(.8)), "observedAt", observed, "force", force, "acceptedAt", accepted)); err != nil {
		t.Fatal(err)
	}
}
func soundStarts(t *testing.T, f *audioFixture) int {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(f.bin, "breathing-starts"))
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Count(data, []byte("\n"))
}

func TestNativeSoundCatalogPreviewAndProfileObservations(t *testing.T) {
	f := nativeSoundFixture(t)
	response := f.request(t, "GET", "/api/audio/sounds", "user-1", nil)
	decoded, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	catalog := objectValue(decoded)
	before, err := os.ReadFile(filepath.Join(f.h.root, "users/user-1/sound-library.json"))
	if err != nil {
		t.Fatal(err)
	}
	response = f.request(t, "POST", "/api/audio/sounds/preview", "user-1", j.New("sequence", "laugh pause-10ms", "catalog", catalog, "duration", float64(25), "playbackId", j.New("ignored", true)))
	if response.Code != 200 || !strings.Contains(response.Body.String(), "audio") {
		t.Fatal("preview failed", response.Code, response.Body.String())
	}
	after, err := os.ReadFile(filepath.Join(f.h.root, "users/user-1/sound-library.json"))
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("preview changed catalog", err)
	}
	response = f.request(t, "GET", "/api/audio/sounds/recording?id=expressions/v1-laugh-short-01.opus", "user-1", nil)
	if response.Code != 200 || !strings.Contains(response.Header().Get("Content-Type"), "audio/ogg") {
		t.Fatal(response.Code, response.Body.String())
	}
	response = f.request(t, "GET", "/api/audio/sounds/recording?id=../secret", "user-1", nil)
	if response.Code < 400 {
		t.Fatal("recording path traversal admitted")
	}
	context, err := f.h.soundQuery(t.Context(), "user-1", j.New("op", "context"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(j.Encode(context)), "private") || strings.Contains(string(j.Encode(context)), ".opus") {
		t.Fatal("private components exposed", context)
	}
	catalog.Set("revision", "stale")
	response = f.request(t, "PUT", "/api/audio/sounds", "user-1", catalog)
	if response.Code != 409 {
		t.Fatal("stale edit admitted", response.Code, response.Body.String())
	}
	saved := filepath.Join(f.h.root, "users/user-1/sound-library.json")
	if err := os.Remove(saved); err != nil {
		t.Fatal(err)
	}
	response = f.request(t, "GET", "/api/audio/sounds", "user-1", nil)
	if response.Code < 400 {
		t.Fatal("known missing catalog became fresh defaults")
	}
	response = f.request(t, "GET", "/api/audio/sounds", "user-2", nil)
	if response.Code != 200 {
		t.Fatal("one damaged profile blocked a healthy profile", response.Code, response.Body.String())
	}
}

func TestNativeTemporarySoundReplacementStopAndDefaultResumption(t *testing.T) {
	f := nativeSoundFixture(t)
	soundSettings(t, f, "user-1", "sfx:public", 1, false, nil)
	soundSettings(t, f, "user-1", "sfx:public", 2, false, nil)
	if soundStarts(t, f) != 1 {
		t.Fatal("unchanged default restarted")
	}
	play := func(id string) {
		t.Helper()
		response := f.request(t, "POST", "/api/audio/sounds/playback/"+id, "user-1", j.New("sequence", "public", "duration", "5s"))
		if response.Code != 200 {
			t.Fatal(response.Code, response.Body.String())
		}
	}
	play("first")
	state, err := f.p.Call(t.Context(), "audioState", "user-1", nil)
	if err != nil || contextNumber(objectValue(state).Get("active")) <= 0 {
		t.Fatal("temporary loop appeared idle to release coordination", state, err)
	}
	f.p.sound.mu.Lock()
	old := f.p.sound.loop
	f.p.sound.mu.Unlock()
	play("second")
	select {
	case <-old.done:
	default:
		t.Fatal("replacement retained original response wait")
	}
	response := f.request(t, "DELETE", "/api/audio/sounds/playback/first", "user-1", nil)
	if response.Code != 200 || soundStatus(t, f, "user-1").Get("playbackId") != "second" {
		t.Fatal("old stop cancelled replacement")
	}
	f.p.sound.mu.Lock()
	err = f.p.finishSoundLoopLocked(t.Context(), old, 0)
	f.p.sound.mu.Unlock()
	if err != nil || soundStatus(t, f, "user-1").Get("playbackId") != "second" {
		t.Fatal("old expiry cancelled replacement", err)
	}
	response = f.request(t, "DELETE", "/api/audio/sounds/playback/second", "user-2", nil)
	if response.Code != 200 || soundStatus(t, f, "user-1").Get("playbackId") != "second" {
		t.Fatal("another profile stopped loop")
	}
	response = f.request(t, "DELETE", "/api/audio/sounds/playback/second", "user-1", nil)
	status := soundStatus(t, f, "user-1")
	if response.Code != 200 || status.Get("loop") != nil || status.Get("source") != "default" {
		t.Fatal("saved default did not resume", response.Code, status)
	}
	response = f.request(t, "DELETE", "/api/audio/breathing", "user-1", nil)
	if response.Code != 200 || soundStatus(t, f, "user-1").Get("playing") != false {
		t.Fatal("explicit Stop failed")
	}
	soundSettings(t, f, "user-1", "sfx:public", 3, true, float64(1))
	if soundStatus(t, f, "user-1").Get("playing") != false {
		t.Fatal("old settings completion reversed explicit Stop")
	}
	soundSettings(t, f, "user-1", "sfx:public", 4, true, float64(time.Now().UnixMicro()+1))
	if soundStatus(t, f, "user-1").Get("source") != "default" {
		t.Fatal("new user choice could not reset explicit Stop")
	}
}

func TestNativeSoundExpiryAndForegroundReleaseResponseWait(t *testing.T) {
	f := nativeSoundFixture(t)
	soundSettings(t, f, "user-1", "sfx:public", 1, false, nil)
	response := f.request(t, "POST", "/api/audio/sounds/playback/expiry", "user-1", j.New("sequence", "public", "duration", "80ms"))
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	f.p.sound.mu.Lock()
	loop := f.p.sound.loop
	f.p.sound.mu.Unlock()
	select {
	case <-loop.done:
	case <-time.After(2 * time.Second):
		t.Fatal("temporary loop failed to expire")
	}
	if status := soundStatus(t, f, "user-1"); status.Get("source") != "default" || status.Get("loop") != nil {
		t.Fatal(status)
	}
	config, err := f.h.audioConfig()
	if err != nil {
		t.Fatal(err)
	}
	settings := j.New("audioOutputDevices", []any{"jabra"})
	catalog, err := f.h.soundQuery(t.Context(), "user-1", j.New("op", "load"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.p.startSoundLoop(t.Context(), "user-1", j.New("sequence", "public", "playbackId", "reply-loop", "messageId", float64(7), "config", config, "settings", settings), objectValue(catalog), 5000)
	if err != nil {
		t.Fatal(err)
	}
	f.p.sound.mu.Lock()
	loop = f.p.sound.loop
	f.p.sound.mu.Unlock()
	f.p.soundForeground("user-1", true)
	select {
	case <-loop.done:
		t.Fatal("foreground interruption released reply wait before completion")
	default:
	}
	f.p.soundForeground("user-1", false)
	select {
	case <-loop.done:
	default:
		t.Fatal("foreground completion retained reply wait")
	}
	if soundStatus(t, f, "user-1").Get("source") != "default" {
		t.Fatal("foreground completion did not restore default")
	}
}

func TestNativeSoundDrainPreservesStatusAndStop(t *testing.T) {
	f := nativeSoundFixture(t)
	f.h.executionDraining.Store(true)
	for _, item := range []struct {
		method, path string
		input        *j.Object
		status       int
	}{
		{"PUT", "/api/audio/sounds", j.New(), 503},
		{"POST", "/api/audio/sounds/playback", j.New("sequence", "public"), 503},
		{"POST", "/api/audio/sounds/preview", j.New("sequence", "laugh"), 503},
		{"GET", "/api/audio/breathing", nil, 200},
		{"DELETE", "/api/audio/breathing", nil, 200},
		{"DELETE", "/api/audio/sounds/playback", nil, 200},
	} {
		response := f.request(t, item.method, item.path, "user-1", item.input)
		if response.Code != item.status {
			t.Fatal(item.method, item.path, response.Code, response.Body.String())
		}
	}
}

func TestNativeArchiveDeletionPreservesPreferenceAndPlaybackOwnership(t *testing.T) {
	for _, mode := range []string{"selected-default", "active-variation", "unrelated-stopped"} {
		t.Run(mode, func(t *testing.T) {
			f := nativeSoundFixture(t)
			directory := filepath.Join(f.h.root, "users/user-1/breathing-presets")
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"calm.wav", "other.wav"} {
				if err := os.WriteFile(filepath.Join(directory, name), []byte("controlled audio"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			filename := "other.wav"
			if mode == "selected-default" {
				filename = "calm.wav"
			}
			loaded := f.h.setting("user-1", "load-user", nil)
			if loaded.Has("error") {
				t.Fatal(loaded)
			}
			request := j.New("op", "save-user", "callId", uuid(), "value", objectValue(loaded.Get("result")).Copy().Merge(j.New("defaultBreathingPreset", filename, "workspace", "preserved")))
			for request != nil {
				reply := f.h.privateSettings("user-1", request)
				if reply.Has("error") {
					t.Fatal(reply)
				}
				request = objectValue(reply.Get("next"))
			}
			if err := f.h.applySoundSettings(t.Context(), "user-1", false, nil); err != nil {
				t.Fatal(err)
			}
			config, err := f.h.audioConfig()
			if err != nil {
				t.Fatal(err)
			}
			if mode == "active-variation" {
				if _, err := f.p.soundAudio(t.Context(), "user-1", config, j.New("op", "breathing-start", "preset", j.New("filename", "calm.wav"), "path", filepath.Join(directory, "calm.wav"), "volume", float64(1), "baseVolume", float64(.25), "devices", []any{"jabra"}, "isDefault", false)); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "unrelated-stopped" {
				if _, err := f.h.runAudioApplication(t.Context(), "user-1", j.New("kind", "sound", "method", "end-breathing")); err != nil {
					t.Fatal(err)
				}
			}
			response := f.request(t, "DELETE", "/api/media/breathing:calm.wav", "user-1", nil)
			if response.Code != 200 {
				t.Fatal(response.Code, response.Body.String())
			}
			saved := objectValue(f.h.setting("user-1", "load-user", nil).Get("result"))
			expected := filename
			if mode == "selected-default" {
				expected = ""
			}
			if saved.Get("defaultBreathingPreset") != expected || saved.Get("workspace") != "preserved" {
				t.Fatal("deletion replaced unrelated preferences", saved)
			}
			status := soundStatus(t, f, "user-1")
			if mode == "active-variation" {
				if objectValue(status.Get("preset")).Get("filename") != "other.wav" || status.Get("source") != "default" {
					t.Fatal("remaining default did not resume", status)
				}
			} else if status.Get("playing") != false {
				t.Fatal("deletion restarted unrelated playback", status)
			}
			if _, err := os.Stat(filepath.Join(directory, "calm.wav")); !os.IsNotExist(err) {
				t.Fatal("deleted preset remains", err)
			}
			if _, err := os.Stat(filepath.Join(directory, "other.wav")); err != nil {
				t.Fatal("other preset removed", err)
			}
		})
	}
}

func TestNativeSoundContextRefreshIsPrivateScopedAndOptional(t *testing.T) {
	f := nativeSoundFixture(t)
	if err := os.WriteFile(filepath.Join(f.h.root, "CONTEXT.md"), []byte("{{SOUND_CATALOG}}{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	input := j.New("settings", j.New(), "workspace", "/tmp", "availableTools", []any{"play_sfx"})
	snapshot, err := f.h.systemContext(t.Context(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	original := stringValue(objectValue(snapshot.Get("values")).Get("SOUND_CATALOG"))
	if !strings.Contains(original, "A public loop") || strings.Contains(original, "private") || strings.Contains(original, ".opus") {
		t.Fatal("context exposed private components or omitted public metadata", original)
	}
	catalog, err := f.h.soundQuery(t.Context(), "user-1", j.New("op", "load"))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(values(objectValue(catalog).Get("presets"))[0]).Set("description", "Updated {{USER}} literally")
	if _, err := f.h.saveSoundCatalog(t.Context(), "user-1", catalog); err != nil {
		t.Fatal(err)
	}
	updated, err := f.h.systemContext(t.Context(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stringValue(objectValue(updated.Get("values")).Get("SOUND_CATALOG")), "Updated {{USER}} literally") {
		t.Fatal("new context did not refresh")
	}
	if stringValue(objectValue(snapshot.Get("values")).Get("SOUND_CATALOG")) != original {
		t.Fatal("refresh changed an older context frame")
	}
	for _, overrides := range []*j.Object{j.New("toolsEnabled", false), j.New("kind", "tool"), j.New("availableTools", []any{})} {
		hidden, err := f.h.systemContext(t.Context(), "user-1", input.Copy().Merge(overrides))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(stringValue(objectValue(hidden.Get("values")).Get("SOUND_CATALOG")), "public") {
			t.Fatal("context bypassed visibility", hidden)
		}
	}
	other, err := f.h.systemContext(t.Context(), "user-2", input)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(stringValue(objectValue(other.Get("values")).Get("SOUND_CATALOG")), "public") {
		t.Fatal("catalog crossed profiles", other)
	}
	if err := os.WriteFile(filepath.Join(f.h.root, "users/user-1/sound-library.json"), []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	damaged, err := f.h.systemContext(t.Context(), "user-1", input)
	if err != nil || strings.Contains(stringValue(objectValue(damaged.Get("values")).Get("SOUND_CATALOG")), "public") {
		t.Fatal("optional damaged catalog blocked context", damaged, err)
	}
}

func TestNativeOneShotReplacesTemporaryLoopAndResumesDefault(t *testing.T) {
	f := nativeSoundFixture(t)
	soundSettings(t, f, "user-1", "sfx:public", 1, false, nil)
	response := f.request(t, "POST", "/api/audio/sounds/playback/reply-loop", "user-1", j.New("sequence", "public", "duration", "5s"))
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	f.p.sound.mu.Lock()
	loop := f.p.sound.loop
	f.p.sound.mu.Unlock()
	response = f.request(t, "POST", "/api/audio/sounds/playback/One-Shot", "user-1", j.New("sequence", "laugh pause-10ms laugh"))
	if response.Code != 200 || !strings.Contains(response.Body.String(), "durationSeconds") {
		t.Fatal("native foreground failed", response.Code, response.Body.String())
	}
	select {
	case <-loop.done:
	default:
		t.Fatal("foreground completion retained loop wait")
	}
	if status := soundStatus(t, f, "user-1"); status.Get("loop") != nil || status.Get("source") != "default" {
		t.Fatal("foreground failed to restore default", status)
	}
	if len(f.p.calls.inventory("user-1")) != 0 {
		t.Fatal("completed sound retained its physical receipt")
	}
	commands, err := os.ReadFile(filepath.Join(f.bin, "commands.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	count := bytes.Count(commands, []byte(`"command": "paplay"`))
	if count != 1 {
		t.Fatal("sound did not play exactly once", count)
	}
	response = f.request(t, "POST", "/api/audio/sounds/playback", "user-1", j.New("sequence", "missing-sound"))
	if response.Code != 400 {
		t.Fatal("invalid sequence changed its error contract", response.Code, response.Body.String())
	}
	commands, err = os.ReadFile(filepath.Join(f.bin, "commands.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Count(commands, []byte(`"command": "paplay"`)) != count {
		t.Fatal("invalid sequence played audio")
	}
}

func TestNativeSoundToolsKeepArgumentsAndAcceptedResults(t *testing.T) {
	f := nativeSoundFixture(t)
	invoke := func(name string, args *j.Object) *j.Object {
		t.Helper()
		fields := j.New("callId", uuid(), "messageId", float64(42))
		prepared := invokeUntilCompleted(t, f.h, t.Context(), "user-1", name, args, fields)
		q := objectValue(prepared.Get("next"))
		effect := objectValue(q.Get("effect"))
		if effect.Get("kind") != "sound" || name == "play_sfx" && effect.Get("messageId") != float64(42) {
			t.Fatal("native sound tool lost its invocation", prepared)
		}
		value, err := f.h.runAudioApplication(t.Context(), "user-1", effect)
		if err != nil {
			t.Fatal(err)
		}
		fields.Set("next", q)
		fields.Set("outcome", j.New("result", value))
		finished := f.h.InvokeTool(t.Context(), "user-1", name, args, fields)
		result := objectValue(finished.Get("result"))
		if result.Get("ok") != true {
			t.Fatal(finished)
		}
		before := soundStarts(t, f)
		replay := f.h.InvokeTool(t.Context(), "user-1", name, j.New("sequence", "missing"), j.New("callId", fields.Get("callId")))
		if !j.DeepEqual(replay.Get("result"), result) || soundStarts(t, f) != before {
			t.Fatal("lost tool reply changed or repeated accepted sound", replay)
		}
		ack := f.h.InvokeTool(t.Context(), "user-1", name, nil, j.New("callId", fields.Get("callId"), "next", finished.Get("next"), "acknowledged", true))
		if ack.Get("acknowledged") != true {
			t.Fatal("tool receipt was not acknowledged", ack)
		}
		return result
	}
	catalog := invoke("sound_catalog", j.New())
	if !strings.Contains(stringValue(catalog.Get("text")), "play_sfx") || strings.Contains(stringValue(catalog.Get("text")), "<sfx") {
		t.Fatal("sound catalog guidance changed", catalog)
	}
	loop := invoke("play_sfx", j.New("sequence", "public", "duration", "20s"))
	data := objectValue(loop.Get("data"))
	if data.Get("looping") != true || data.Get("durationSeconds") != float64(20) || data.Has("playbackId") || !strings.Contains(stringValue(loop.Get("text")), "Looping public for 20s") {
		t.Fatal("loop tool contract changed", loop)
	}
	invoke("stop_sfx", j.New())
	oneShot := invoke("play_sfx", j.New("sequence", "laugh"))
	if !strings.Contains(stringValue(oneShot.Get("text")), "performance finished") {
		t.Fatal(oneShot)
	}
}

func TestFollowingResponseSoundWaitsForForegroundAdmissionAndCanCancelIndependently(t *testing.T) {
	for _, cancelQueued := range []bool{false, true} {
		t.Run(map[bool]string{false: "completion", true: "cancel"}[cancelQueued], func(t *testing.T) {
			f := nativeSoundFixture(t)
			soundSettings(t, f, "user-1", "sfx:public", 1, false, nil)
			if _, err := f.h.runAudioApplication(t.Context(), "user-1", j.New("kind", "sound", "method", "play", "sequence", "public", "duration", "5s", "messageId", float64(7))); err != nil {
				t.Fatal(err)
			}
			f.p.sound.mu.Lock()
			loop := f.p.sound.loop
			f.p.sound.mu.Unlock()
			gate := filepath.Join(f.bin, "hold-playback")
			if err := os.WriteFile(gate, nil, 0600); err != nil {
				t.Fatal(err)
			}
			foreground, cancelForeground := context.WithCancel(t.Context())
			queued, cancel := context.WithCancel(t.Context())
			t.Cleanup(func() { cancel(); cancelForeground(); _ = os.Remove(gate) })
			finished := make(chan error, 1)
			go func() {
				_, err := f.h.runAudioApplication(foreground, "user-1", j.New("kind", "sound", "method", "play", "sequence", "laugh", "messageId", float64(8)))
				finished <- err
			}()
			deadline := time.Now().Add(3 * time.Second)
			for {
				if data, err := os.ReadFile(filepath.Join(f.bin, "player-started")); err == nil && string(data) == "paplay" {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("foreground sound did not start")
				}
				time.Sleep(time.Millisecond)
			}
			following := make(chan error, 1)
			go func() {
				_, err := f.h.runAudioApplication(queued, "user-1", j.New("kind", "sound", "method", "play", "sequence", "laugh", "messageId", float64(7)))
				following <- err
			}()
			select {
			case err := <-following:
				t.Fatal("following response did not wait for the interrupted loop", err)
			case <-time.After(50 * time.Millisecond):
			}
			if cancelQueued {
				cancel()
				select {
				case err := <-following:
					if !errors.Is(err, context.Canceled) {
						t.Fatal("queued cancellation lost its cause", err)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("queued cancellation did not return")
				}
			}
			select {
			case <-loop.done:
				t.Fatal("queued sound released another foreground owner's loop")
			default:
			}
			if err := os.Remove(gate); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-finished:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("foreground did not finish")
			}
			if !cancelQueued {
				select {
				case err := <-following:
					if err != nil {
						t.Fatal("following response raced foreground admission cleanup", err)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("following response remained blocked")
				}
			}
			if soundStatus(t, f, "user-1").Get("source") != "default" {
				t.Fatal("response sequence did not restore saved default")
			}
			commands, err := os.ReadFile(filepath.Join(f.bin, "commands.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			expected := 2
			if cancelQueued {
				expected = 1
			}
			if bytes.Count(commands, []byte(`"command": "paplay"`)) != expected {
				t.Fatal("response cancellation or sequencing repeated playback")
			}
			deadline = time.Now().Add(3 * time.Second)
			for len(f.p.calls.inventory("user-1")) > 0 {
				if time.Now().After(deadline) {
					t.Fatal("cancelled response did not finish native outcome cleanup")
				}
				time.Sleep(time.Millisecond)
			}
		})
	}
}

func TestDelayedProfileSettingsKeepNewerSharedRoutingAndTheirOwnPreference(t *testing.T) {
	f := nativeSoundFixture(t)
	if _, err := f.h.runAudioApplication(t.Context(), "user-2", j.New("kind", "sound", "method", "end-breathing")); err != nil {
		t.Fatal(err)
	}
	config, err := f.h.audioConfig()
	if err != nil {
		t.Fatal(err)
	}
	newer := j.New("defaultBreathingPreset", "", "audioOutputDevices", []any{"jabra"}, "breathingVolume", float64(.7), "speechVolume", float64(.8))
	if err := f.p.configureSoundSettings(t.Context(), "user-1", j.New("config", config, "settings", newer, "observedAt", float64(100))); err != nil {
		t.Fatal(err)
	}
	older := j.New("defaultBreathingPreset", "saved.wav", "audioOutputDevices", []any{"old-output"}, "breathingVolume", float64(.1), "speechVolume", float64(.2))
	if err := f.p.configureSoundSettings(t.Context(), "user-2", j.New("config", config, "settings", older, "observedAt", float64(50))); err != nil {
		t.Fatal(err)
	}
	f.p.sound.mu.Lock()
	defer f.p.sound.mu.Unlock()
	for _, user := range []string{"user-1", "user-2"} {
		saved := objectValue(objectValue(f.p.sound.configurations.Get(user)).Get("settings"))
		if !j.DeepEqual(saved.Get("audioOutputDevices"), []any{"jabra"}) || saved.Get("breathingVolume") != float64(.7) || saved.Get("speechVolume") != float64(.8) {
			t.Fatal("delayed profile reverted shared devices or gain", user, saved)
		}
		if user == "user-2" && saved.Get("defaultBreathingPreset") != "saved.wav" {
			t.Fatal("delayed profile lost its own saved preference", saved)
		}
	}
}

func TestEmptyDefaultSettingsDoNotInitializeAnUnusedAudioRuntime(t *testing.T) {
	f := nativeSoundFixture(t)
	if f.p.audio.Initialized() {
		t.Fatal("catalog editing initialized physical audio")
	}
	if err := f.p.configureSoundSettings(t.Context(), "user-1", j.New("config", j.New("appRoot", f.h.appRoot), "settings", j.New("defaultBreathingPreset", ""), "observedAt", float64(1))); err != nil {
		t.Fatal(err)
	}
	if err := f.p.configureSoundSettings(t.Context(), "user-1", j.New("refresh", true)); err != nil {
		t.Fatal(err)
	}
	if f.p.audio.Initialized() {
		t.Fatal("empty default initialized audio without a playback request")
	}
}

func TestStoppingNativeSoundDuringLoopStartupDoesNotWaitForReadiness(t *testing.T) {
	f := nativeSoundFixture(t)
	gate := filepath.Join(f.bin, "hold-breathing-start")
	if err := os.WriteFile(gate, nil, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(func() { cancel(); _ = os.Remove(gate) })
	started := make(chan error, 1)
	go func() {
		_, err := f.h.runAudioApplication(ctx, "user-1", j.New("kind", "sound", "method", "play", "sequence", "public", "duration", "5s", "playbackId", "starting"))
		started <- err
	}()
	deadline := time.Now().Add(3 * time.Second)
	for soundStarts(t, f) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("native loop never reached player startup")
		}
		time.Sleep(time.Millisecond)
	}
	stopped := make(chan error, 1)
	go func() {
		_, err := f.h.runAudioApplication(ctx, "user-1", j.New("kind", "sound", "method", "stop", "playbackId", "starting"))
		stopped <- err
	}()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Stop waited for the slow player's startup lock")
	}
	select {
	case err := <-started:
		if err == nil {
			t.Fatal("cancelled startup reported a playing loop")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled loop startup did not finish")
	}
	if soundStatus(t, f, "user-1").Get("playing") != false {
		t.Fatal("cancelled startup left a background player")
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	response := f.request(t, "POST", "/api/audio/sounds/playback/next", "user-1", j.New("sequence", "public", "duration", "100ms"))
	if response.Code != 200 {
		t.Fatal("cancelled startup retained sound admission", response.Code, response.Body.String())
	}
	f.request(t, "DELETE", "/api/audio/sounds/playback/next", "user-1", nil)
}

func TestAppliedSoundCatalogRefreshesAndRepairsWithoutReplacingNewerEdit(t *testing.T) {
	f := nativeSoundFixture(t)
	soundSettings(t, f, "user-1", "sfx:public", 1, false, nil)
	starts := soundStarts(t, f)
	var injected, blocked atomic.Bool
	blocked.Store(true)
	original := f.h.effect
	f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		value, err := original(ctx, action, user, args)
		if err == nil && action == "sounds" {
			op := objectValue(args).Get("op")
			if op == "publish" && !injected.Swap(true) {
				return objectValue(value).Copy().Merge(j.New("error", "Directory flush failed", "published", true, "retryable", true)), nil
			}
			if op == "confirm" && blocked.Load() {
				return j.New("error", "Directory still unavailable", "retryable", true), nil
			}
		}
		return value, err
	}
	catalog, err := f.h.soundQuery(t.Context(), "user-1", j.New("op", "load"))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(values(objectValue(catalog).Get("presets"))[0]).Set("sequence", "laugh pause-10ms")
	if _, err := f.h.saveSoundCatalog(t.Context(), "user-1", catalog); err == nil || !strings.Contains(err.Error(), "applied") {
		t.Fatal("applied saving failure was hidden", err)
	}
	if soundStarts(t, f) != starts+1 {
		t.Fatal("published catalog was not reconciled with live breathing")
	}
	newer, err := f.h.soundQuery(t.Context(), "user-1", j.New("op", "load"))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(values(objectValue(newer).Get("presets"))[0]).Set("description", "Newer label")
	if _, err := f.h.saveSoundCatalog(t.Context(), "user-1", newer); err != nil {
		t.Fatal("pending confirmation blocked a later editor", err)
	}
	refreshed := soundStarts(t, f)
	if refreshed != starts+2 || objectValue(soundStatus(t, f, "user-1").Get("preset")).Get("description") != "Newer label" {
		t.Fatal("newer preset metadata was not applied to breathing status")
	}
	path := filepath.Join(f.h.root, "users/user-1/sound-library.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	blocked.Store(false)
	deadline := time.Now().Add(3 * time.Second)
	for {
		f.h.pendingMu.Lock()
		remaining := len(f.h.pending)
		f.h.pendingMu.Unlock()
		if remaining == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("applied sound catalog did not finish confirmation")
		}
		time.Sleep(time.Millisecond)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) || !strings.Contains(string(after), "Newer label") {
		t.Fatal("confirmation overwrote newer catalog bytes", err)
	}
	if soundStarts(t, f) != refreshed {
		t.Fatal("confirmation repeated physical breathing refresh")
	}
}

func TestSavedDefaultSettingsRecoverApplicationAndPreserveALaterStop(t *testing.T) {
	for _, stopBeforeRecovery := range []bool{false, true} {
		t.Run(map[bool]string{false: "resume", true: "explicit-stop"}[stopBeforeRecovery], func(t *testing.T) {
			f := nativeSoundFixture(t)
			var unavailable atomic.Bool
			unavailable.Store(true)
			original := f.h.effect
			f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				if action == "soundSettings" && unavailable.Load() {
					return nil, errors.New("Native settings application temporarily unavailable")
				}
				return original(ctx, action, user, args)
			}
			response := f.request(t, "POST", "/api/settings/user-preferences", "user-1", j.New("workspace", "", "defaultBreathingPreset", "sfx:public"))
			if response.Code != 500 {
				t.Fatal("failed settings application reported success", response.Code, response.Body.String())
			}
			if objectValue(f.h.setting("user-1", "load-user", nil).Get("result")).Get("defaultBreathingPreset") != "sfx:public" {
				t.Fatal("application failure discarded saved preference")
			}
			path := filepath.Join(f.h.root, "users/user-1/settings.json")
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if stopBeforeRecovery {
				if _, err := f.h.runAudioApplication(t.Context(), "user-1", j.New("kind", "sound", "method", "end-breathing")); err != nil {
					t.Fatal(err)
				}
			}
			unavailable.Store(false)
			deadline := time.Now().Add(3 * time.Second)
			for {
				f.h.pendingMu.Lock()
				remaining := len(f.h.pending)
				f.h.pendingMu.Unlock()
				if remaining == 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("saved default did not recover its native application")
				}
				time.Sleep(time.Millisecond)
			}
			status := soundStatus(t, f, "user-1")
			if stopBeforeRecovery {
				if status.Get("playing") != false {
					t.Fatal("old settings retry reversed a later explicit Stop", status)
				}
			} else if status.Get("source") != "default" {
				t.Fatal("saved default was not applied after recovery", status)
			}
			after, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(before, after) {
				t.Fatal("application repair rewrote saved preferences", err)
			}
		})
	}
}

func TestRecordingStreamRejectsAFileReplacedByALinkAfterLookup(t *testing.T) {
	f := nativeSoundFixture(t)
	secret := filepath.Join(t.TempDir(), "private")
	if err := os.WriteFile(secret, []byte("private bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	original := f.h.effect
	f.h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		value, err := original(ctx, action, user, args)
		if err == nil && action == "sounds" && objectValue(args).Get("op") == "recording-path" {
			path := stringValue(objectValue(value).Get("result"))
			if err := os.Remove(path); err != nil {
				return nil, err
			}
			if err := os.Symlink(secret, path); err != nil {
				return nil, err
			}
		}
		return value, err
	}
	response := f.request(t, "GET", "/api/audio/sounds/recording?id=expressions/v1-laugh-short-01.opus", "user-1", nil)
	if response.Code < 400 || strings.Contains(response.Body.String(), "private bytes") {
		t.Fatal("recording stream followed a replacement link", response.Code, response.Body.String())
	}
}
