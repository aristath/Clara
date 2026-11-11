package domains

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

type audioFixture struct {
	h             *Handler
	p             *ExecutionProvider
	bin           string
	beforePublish func(*j.Object)
}

func TestAudioDrainRejectsNewRecordingPlaybackAndReplayButKeepsStatusAndStop(t *testing.T) {
	f := nativeAudioFixture(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("draining admitted fresh speech inference")
	}))
	f.asset(t, "user-1", "recipe", speechRecipeMIME, j.Encode(j.New("text", "Saved words", "mode", "custom", "language", "English")))
	f.h.executionDraining.Store(true)
	for _, item := range []struct {
		method, path string
		input        *j.Object
		status       int
	}{
		{"POST", "/api/audio/record", j.New("device", "jabra"), 503},
		{"POST", "/api/audio/playback", j.New("assetId", "recipe"), 503},
		{"POST", "/api/audio/speech/recipe", j.New(), 503},
		{"GET", "/api/assets/recipe?stream=1", nil, 503},
		{"GET", "/api/audio/outputs", nil, 200},
		{"DELETE", "/api/audio/record", nil, 200},
		{"DELETE", "/api/audio/playback", nil, 200},
	} {
		w := f.request(t, item.method, item.path, "user-1", item.input)
		if w.Code != item.status {
			t.Fatal(item.method, item.path, w.Code, w.Body.String())
		}
	}
	if len(f.p.calls.inventory("user-1")) != 0 {
		t.Fatal("draining created a physical recording/playback")
	}
}

func nativeAudioFixture(t *testing.T, backend http.Handler) *audioFixture {
	t.Helper()
	service := httptest.NewServer(backend)
	t.Cleanup(service.Close)
	root, app, bin := t.TempDir(), t.TempDir(), t.TempDir()
	for _, dir := range []string{filepath.Join(app, "data"), filepath.Join(app, "docs")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	repo, _ := filepath.Abs("../../..")
	if err := os.CopyFS(filepath.Join(app, "data", "tools"), os.DirFS(filepath.Join(repo, "data", "tools"))); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"docs/qwen-tts.md", "package.json"} {
		data, err := os.ReadFile(filepath.Join(repo, file))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(app, file), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write := func(path string, value any) {
		t.Helper()
		if err := os.WriteFile(path, j.Encode(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(app, "data", "runtime.json"), j.New("services", j.New("ttsBaseUrl", service.URL), "media", j.New("ttsTimeoutMs", 5000, "ffmpeg", "/usr/bin/ffmpeg"), "audio", j.New("wakeRoot", bin)))
	write(filepath.Join(app, "data", "audio.json"), j.New("baseURL", service.URL, "streamingBaseURLs", []any{service.URL}, "model", "fixture/model", "cacheDir", filepath.Join(bin, "cache"), "ffmpeg", "/usr/bin/ffmpeg", "ffprobe", "/usr/bin/ffprobe", "limits", j.New("maxAudioBytes", 1048576, "maxResponseBytes", 1048576, "maxRequestBytes", 1048576, "maxDiagnosticBytes", 4096, "metadataTimeoutSeconds", 2, "probeTimeoutSeconds", 5, "maxPendingAudioBytes", 1048576)))
	devices, err := os.ReadFile(filepath.Join(repo, "packages/audio-transcription/host/testdata/devices.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "devices.json"), devices, 0600); err != nil {
		t.Fatal(err)
	}
	program := `#!/usr/bin/python3
import json,os,pathlib,struct,sys,time
root=pathlib.Path(__file__).parent
name=pathlib.Path(sys.argv[0]).name
args=sys.argv[1:]
with (root/'commands.jsonl').open('a') as f:f.write(json.dumps({'command':name,'args':args})+'\n')
if name=='pactl':
 if (root/'unavailable').exists():sys.exit(1)
 data=json.loads((root/'devices.json').read_text())
 if args[0] in ('get-default-source','get-default-sink'):print('jabra')
 elif args[-1] in ('sources','sinks'):print(json.dumps(data[args[-1]]))
 elif args[-1]=='modules':print('[]')
 elif args[-1]=='sink-inputs':print('[]')
 elif args[0]=='load-module':print('42')
elif name=='parec':
 if (root/'hold-capture').exists():sys.stdout.buffer.write(b'\x00\x40');sys.stdout.buffer.flush();time.sleep(30)
 pcm=struct.pack('<h',16384)*80000
 sys.stdout.buffer.write(pcm);sys.stdout.buffer.flush();time.sleep(30)
elif name=='paplay':
 if (root/'hold-playback').exists():time.sleep(30)
elif name=='pacat':
 (root/'player-started').write_text('pacat')
 if (root/'hold-playback').exists():time.sleep(30)
 (root/'played.pcm').write_bytes(sys.stdin.buffer.read())
`
	for _, command := range []string{"pactl", "parec", "paplay", "pacat"} {
		if err := os.WriteFile(filepath.Join(bin, command), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
	// Every executable lookup is controlled, and Node is deliberately absent.
	t.Setenv("PATH", bin)
	f := &audioFixture{bin: bin}
	f.p = NewExecutionProvider(root, func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "audioPublication" {
			if f.beforePublish != nil {
				f.beforePublish(objectValue(args))
			}
			reply := f.h.publishCapture(ctx, user, objectValue(args))
			if reply.Has("error") {
				return nil, errors.New(stringValue(reply.Get("error")))
			}
			return reply.Get("result"), nil
		}
		if action == "audioPlaybackChanged" {
			return nil, errors.New("Node unavailable")
		}
		return nil, errors.New("Unexpected legacy effect: " + action)
	})
	f.h = New(root, app, "user-1", f.p.Call)
	f.h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "user-2"}, nil })
	streams := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q, err := body(r)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		if q.Get("action") == "audioStream" {
			f.p.StreamAudio(w, r, stringValue(q.Get("user")), objectValue(q.Get("args")))
		} else {
			f.p.StreamLevels(w, r, stringValue(q.Get("user")), objectValue(q.Get("args")))
		}
	}))
	f.h.SetStreamEffect(func(ctx context.Context, action, user string, args any) (*http.Response, error) {
		r, err := http.NewRequestWithContext(ctx, "POST", streams.URL, bytes.NewReader(j.Encode(j.New("action", action, "user", user, "args", args))))
		if err != nil {
			return nil, err
		}
		return http.DefaultClient.Do(r)
	})
	t.Cleanup(func() {
		streams.CloseClientConnections()
		streams.Close()
		f.h.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := f.p.Close(ctx); err != nil {
			t.Error("native audio cleanup", err)
		}
	})
	return f
}

func TestNativeCaptureRetainsPublicationAndRecognitionFailureWithoutRecordingAgain(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	f.asset(t, "user-1", "seed", "text/plain", []byte("existing"))
	directory := filepath.Join(f.h.root, "users/user-1/assets")
	held := directory + "-held"
	publication := make(chan *j.Object, 1)
	var once sync.Once
	var attempts atomic.Int64
	f.beforePublish = func(q *j.Object) {
		attempts.Add(1)
		once.Do(func() {
			if err := os.Rename(directory, held); err != nil {
				t.Error(err)
			}
			publication <- q.Copy()
		})
	}
	effect := j.New("kind", "audio-capture", "seconds", 1, "options", j.New())
	if err := f.h.configureAudioEffect("user-1", effect); err != nil {
		t.Fatal(err)
	}
	if _, err := f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "start", "id", "retained-recording", "input", j.New("operation", "tool-effect", "effect", effect, "job", j.New("owner", j.New("userId", "user-1"))))); err != nil {
		t.Fatal(err)
	}
	var captured *j.Object
	select {
	case captured = <-publication:
	case <-time.After(5 * time.Second):
		t.Fatal("capture did not reach publication")
	}
	if _, err := os.Stat(stringValue(captured.Get("path"))); err != nil {
		t.Fatal("producer bytes were discarded before saving", err)
	}
	_, _ = f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "cancel", "id", "retained-recording"))
	untilRetry := time.Now().Add(3 * time.Second)
	for attempts.Load() < 2 {
		if time.Now().After(untilRetry) {
			t.Fatal("unavailable publication did not retain its captured bytes")
		}
		time.Sleep(time.Millisecond)
	}
	if err := os.Rename(held, directory); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	var reply *j.Object
	for {
		value, err := f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "status", "id", "retained-recording"))
		if err != nil {
			t.Fatal(err)
		}
		reply = objectValue(value)
		if reply.Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("publication did not repair", reply)
		}
		time.Sleep(time.Millisecond)
	}
	result := objectValue(reply.Get("value"))
	asset := objectValue(result.Get("asset"))
	if reply.Has("failure") || asset.Get("id") != captured.Get("id") || result.Get("transcript") != nil || !truthy(result.Get("error")) || attempts.Load() < 2 {
		t.Fatal("completed recording was lost with recognition", string(j.Encode(reply)), attempts.Load())
	}
	commands, err := os.ReadFile(filepath.Join(f.bin, "commands.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(commands), `"command": "parec"`) != 1 {
		t.Fatal("saving recovery repeated recording", string(commands))
	}
	if _, err := f.h.mediaRun(t.Context(), "user-1", "asset-file", media.Record{"id": asset.Get("id")}); err != nil {
		t.Fatal("recording was not published", err)
	}
	if _, err := f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "retained-recording", "receipt", reply.Get("receipt"))); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stringValue(captured.Get("path"))); !os.IsNotExist(err) {
		t.Fatal("acknowledged capture retained scratch bytes", err)
	}
}

func TestNativePlaybackUsesSavedRoutingVolumeAndReturnsGenerationReceipt(t *testing.T) {
	var generated atomic.Int64
	f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		generated.Add(1)
		w.Header().Set("Content-Type", "application/x-ndjson")
		io.WriteString(w, "{\"type\":\"audio\",\"pcm\":\"AAAAAA==\"}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n")
	}))
	if reply := f.h.setting("user-1", "save-device", j.New("audioOutputDevices", []any{"jabra"}, "speechVolume", .4)); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	value, err := f.h.runAudioApplication(t.Context(), "user-1", j.New("kind", "speech-playback", "speech", j.New("text", "Hello", "mode", "custom", "language", "English")))
	if err != nil || objectValue(value).Get("device") != "cpu" || generated.Load() != 1 {
		t.Fatal("speech did not retain its native generation receipt", value, err)
	}
	commands, err := os.ReadFile(filepath.Join(f.bin, "commands.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(commands), `"--device=jabra"`) || !strings.Contains(string(commands), `"--volume=26214"`) || !strings.Contains(string(commands), `"--property=clara.user.id=user-1"`) {
		t.Fatal("selected routing, profile or gain was lost", string(commands))
	}
	state, err := f.h.audioCall(t.Context(), "user-1", j.New("op", "state"))
	if err != nil || objectValue(state).Get("playback") != false {
		t.Fatal("completed playback retained its reservation", state, err)
	}
}

func (f *audioFixture) request(t *testing.T, method, path, user string, input *j.Object) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest(method, path, bytes.NewReader(j.Encode(input)))
	if !f.h.Serve(w, r, user, false) {
		t.Fatal("audio escaped the native owner", path)
	}
	return w
}

func (f *audioFixture) asset(t *testing.T, user, id, mime string, data []byte) {
	t.Helper()
	_, err := f.h.publishMedia(t.Context(), filepath.Join(f.h.root, "users", user, "assets"), bytes.NewReader(data), media.Record{"id": id, "filename": id + ".json", "mimeType": mime, "source": "tool", "buffer": true, "recover": true}, 1000)
	if err != nil {
		t.Fatal(err)
	}
}

func (f *audioFixture) chat(t *testing.T, user, id string) *j.Object {
	t.Helper()
	fields := j.New("directory", filepath.Join(f.h.root, "users", user, "chats"), "userId", user, "sessionId", id, "name", "Voice chat")
	if _, err := f.h.conversationMutation(t.Context(), user, fields, "create"); err != nil {
		t.Fatal(err)
	}
	return fields
}

func TestNativeSpeechReplayAuthorizesCanonicalChatAndOwnedRecipesBeforeGenerating(t *testing.T) {
	var inputs []*j.Object
	f := nativeAudioFixture(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input, err := body(r)
		if err != nil {
			t.Error(err)
			return
		}
		inputs = append(inputs, input)
		w.Header().Set("Content-Type", "application/x-ndjson")
		io.WriteString(w, "{\"type\":\"audio\",\"pcm\":\"AAAAAA==\"}\n{\"type\":\"done\",\"metadata\":{\"device\":\"cpu\",\"sample_rate\":24000}}\n")
	}))
	recipe := j.New("text", "Current words", "mode", "custom", "language", "Greek", "voice", "Vivian", "instructions", "Warmly", "seed", 123)
	f.asset(t, "user-2", "owned", speechRecipeMIME, j.Encode(recipe))
	fields := f.chat(t, "user-1", "chat")
	fields.Merge(j.New("role", "assistant", "requestId", "speech-message", "content", j.New("version", 2, "parts", []any{j.New("type", "audio", "assetId", "inline", "mimeType", speechRecipeMIME, "transcript", recipe.Get("text"), "speech", toolSpeechSettings(recipe))})))
	if _, err := f.h.conversationMutation(t.Context(), "user-1", fields, "append"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		user, id string
		input    *j.Object
		status   int
	}{
		{"user-1", "owned", j.New(), 404}, {"user-1", "inline", j.New("sessionId", "missing"), 404}, {"user-2", "inline", j.New("sessionId", "chat"), 404},
		{"user-1", "inline", j.New("sessionId", nil), 400}, {"user-1", "inline", j.New("sessionId", "chat"), 200}, {"user-2", "owned", j.New(), 200}, {"user-2", "owned", j.New(), 200},
	} {
		w := f.request(t, "POST", "/api/audio/speech/"+tc.id, tc.user, tc.input)
		if w.Code != tc.status {
			t.Fatal(tc, w.Code, w.Body.String())
		}
		if tc.status == 200 && !strings.Contains(w.Body.String(), `"type":"done"`) {
			t.Fatal(w.Body.String())
		}
	}
	if len(inputs) != 3 {
		t.Fatal("unauthorized replay generated audio", len(inputs))
	}
	for _, input := range inputs {
		if input.Get("input") != "Current words" || input.Has("seed") || input.Get("voice") != "Vivian" || input.Get("instructions") != "Warmly" {
			t.Fatal("replay changed words/delivery or reused sampling", string(j.Encode(input)))
		}
	}
	for _, method := range []string{"GET", "HEAD"} {
		if w := f.request(t, method, "/api/audio/speech/owned", "user-2", nil); w.Code != 404 {
			t.Fatal("preloading generated speech", w.Code)
		}
	}
	f.asset(t, "user-2", "wrong-type", "text/plain", []byte("words"))
	f.asset(t, "user-2", "invalid", speechRecipeMIME, []byte(`{"text":"words"}`))
	f.asset(t, "user-2", "large", speechRecipeMIME, bytes.Repeat([]byte{' '}, 1024*1024+1))
	for _, tc := range []struct {
		id     string
		status int
	}{{"wrong-type", 415}, {"invalid", 422}, {"large", 413}} {
		if w := f.request(t, "POST", "/api/audio/speech/"+tc.id, "user-2", j.New()); w.Code != tc.status {
			t.Fatal(tc, w.Code, w.Body.String())
		}
	}
	if len(inputs) != 3 {
		t.Fatal("invalid recipes started generation")
	}
}

func TestNativeAudioPlaybackRejectsUnauthorizedAndOversizedFilesBeforeReservation(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	f.asset(t, "user-2", "foreign", "audio/wav", []byte("RIFFfixture"))
	f.asset(t, "user-1", "image", "image/png", []byte("fixture"))
	f.asset(t, "user-1", "large", "audio/wav", make([]byte, 11*1024*1024))
	for _, tc := range []struct {
		input  *j.Object
		status int
	}{{j.New("assetId", "foreign"), 404}, {j.New("assetId", "image"), 415}, {j.New("assetId", "large"), 413}, {j.New("test", true, "devices", []any{"bad device"}), 400}} {
		w := f.request(t, "POST", "/api/audio/playback", "user-1", tc.input)
		if w.Code != tc.status {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	if _, err := os.Stat(filepath.Join(f.bin, "commands.jsonl")); !os.IsNotExist(err) {
		t.Fatal("rejected playback touched a physical device", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := f.h.runAudioApplication(ctx, "user-1", j.New("kind", "audio-playback", "request", j.New("op", "play-file", "path", "unused"))); err == nil {
		t.Fatal("already-cancelled playback was admitted")
	}
}

func TestCapturePublicationRecoversOriginalBytesWithoutProducerFile(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	path := filepath.Join(t.TempDir(), "microphone.wav")
	if err := os.WriteFile(path, []byte("RIFFretainedWAVE"), 0600); err != nil {
		t.Fatal(err)
	}
	q := j.New("id", "recorded-once", "path", path, "now", 1000)
	reply := f.h.publishCapture(t.Context(), "user-1", q)
	if reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	recovered := f.h.publishCapture(t.Context(), "user-1", q.Copy().Merge(j.New("now", 2000)))
	if recovered.Has("error") || !j.DeepEqual(reply.Get("result"), recovered.Get("result")) {
		t.Fatal("publication repeated its producer or changed receipt", string(j.Encode(recovered)))
	}
}

func TestNativeFocusRoutesClaimExclusivelyAndHonorPrivacyAndProfiles(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	first := f.chat(t, "user-1", "first")
	second := f.chat(t, "user-1", "second")
	for _, fields := range []*j.Object{first, second} {
		fields.Set("changes", j.New("listening_mode", "wake"))
		if _, err := f.h.conversationMutation(t.Context(), "user-1", fields, "session-update"); err != nil {
			t.Fatal(err)
		}
	}
	set := func(user, client, session, sequence string, claim bool) *httptest.ResponseRecorder {
		return f.request(t, "POST", "/api/audio/voice/focus", user, j.New("clientId", client, "sessionId", session, "sequence", sequence, "claim", claim, "paused", true))
	}
	if w := set("user-1", "visible", "first", "1", true); w.Code != 200 || !strings.Contains(w.Body.String(), `"accepted":false`) {
		t.Fatal("disabled chat stole focus", w.Code, w.Body.String())
	}
	if w := set("user-1", "visible", "second", "2", true); w.Code != 200 || !strings.Contains(w.Body.String(), `"accepted":true`) {
		t.Fatal(w.Code, w.Body.String())
	}
	value, err := f.h.conversationRead(first, "get-public")
	if err != nil || objectValue(value).Get("listening_mode") != "disabled" {
		t.Fatal("claim did not select one chat", value, err)
	}
	if w := set("user-1", "hidden", "second", "1", false); w.Code != 200 || !strings.Contains(w.Body.String(), `"accepted":false`) {
		t.Fatal("hidden heartbeat stole focus", w.Code, w.Body.String())
	}
	if w := set("user-2", "visible", "second", "1", true); w.Code != 404 {
		t.Fatal("profile crossed chat scope", w.Code, w.Body.String())
	}
	if w := set("user-1", "visible", "second", "1", true); !strings.Contains(w.Body.String(), `"accepted":false`) {
		t.Fatal("out-of-order focus admitted", w.Body.String())
	}
	status, err := f.h.voiceStatus(t.Context(), "user-2", "", "")
	if err != nil || status.Get("owned") != false || status.Get("sessionId") != nil {
		t.Fatal("listener leaked another profile", status, err)
	}
	if w := f.request(t, "DELETE", "/api/audio/voice", "user-2", nil); w.Code != 200 || f.p.voiceFocus.Get("userId") != "user-1" {
		t.Fatal("foreign stop released focus", w.Body.String())
	}
	if w := f.request(t, "DELETE", "/api/audio/voice", "user-1", nil); w.Code != 200 || f.p.voiceFocus != nil {
		t.Fatal("owner stop did not release focus", w.Code, w.Body.String())
	}
	for _, input := range []*j.Object{j.New("clientId", "bad client", "sessionId", nil, "sequence", 1), j.New("clientId", "valid", "sessionId", nil, "sequence", 0), j.New("clientId", "valid", "sessionId", nil, "sequence", 3, "paused", "maybe")} {
		if w := f.request(t, "POST", "/api/audio/voice/focus", "user-1", input); w.Code != 400 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}

func TestNativeMetersSharePeakWindowsAndReleaseAbortedReaders(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	config, err := f.h.audioConfig()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	readers := []*http.Response{}
	for _, user := range []string{"user-1", "user-1", "user-2"} {
		response, err := f.h.streamEffect(ctx, "liveSource", user, j.New("channel", "input", "config", config))
		if err != nil {
			t.Fatal(err)
		}
		readers = append(readers, response)
		defer response.Body.Close()
	}
	if err := os.WriteFile(filepath.Join(f.bin, "hold-capture"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	effect := j.New("kind", "audio-capture", "seconds", 5)
	if err := f.h.configureAudioEffect("user-1", effect); err != nil {
		t.Fatal(err)
	}
	if _, err := f.p.Call(ctx, "jobProvider", "user-1", j.New("command", "start", "id", "meter-capture", "input", j.New("operation", "tool-effect", "effect", effect, "job", j.New("owner", j.New("userId", "user-1"))))); err != nil {
		t.Fatal(err)
	}
	peaks := make(chan float64, 3)
	for index, response := range readers {
		go func() {
			scanner := bufio.NewScanner(response.Body)
			for scanner.Scan() {
				value, _ := j.Decode(scanner.Bytes())
				level := objectValue(value)
				if index == 2 {
					if contextNumber(level.Get("peak")) != 0 || level.Get("available") == true {
						peaks <- -1
					} else {
						peaks <- 0
					}
					return
				}
				if contextNumber(level.Get("peak")) == .5 {
					peaks <- .5
					return
				}
			}
			peaks <- -1
		}()
	}
	total := 0.0
	for range 3 {
		select {
		case peak := <-peaks:
			if peak < 0 {
				t.Fatal("meter lost a peak or leaked another profile")
			}
			total += peak
		case <-ctx.Done():
			t.Fatal("meter did not publish shared capture peaks")
		}
	}
	if total != 1 {
		t.Fatal("readers stole another subscriber's peak", total)
	}
	cancel()
	_, _ = f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "cancel", "id", "meter-capture"))
	deadline := time.Now().Add(3 * time.Second)
	for {
		value, err := f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "status", "id", "meter-capture"))
		if err != nil {
			t.Fatal(err)
		}
		reply := objectValue(value)
		if reply.Get("status") == "done" {
			if !reply.Has("failure") {
				t.Fatal("incomplete capture was published")
			}
			_, err = f.p.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "meter-capture", "receipt", reply.Get("receipt")))
			if err != nil {
				t.Fatal(err)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cancelled capture retained its microphone")
		}
		time.Sleep(time.Millisecond)
	}
	for {
		f.p.audioLevels.Lock()
		count := len(f.p.audioLevels.readers)
		f.p.audioLevels.Unlock()
		if count == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("aborted meter consumers remained registered", count)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestNativeMeterSSEUsesCurrentProtocolAndCancelsPrivateSubscription(t *testing.T) {
	f := nativeAudioFixture(t, http.NotFoundHandler())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { f.h.Serve(w, r, "user-1", false) }))
	defer server.Close()
	ctx, cancel := context.WithCancel(t.Context())
	r, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/audio/input-level", nil)
	response, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	if response.Header.Get("Content-Type") != "text/event-stream" || response.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatal(response.Header)
	}
	line, err := bufio.NewReader(response.Body).ReadString('\n')
	if err != nil || line != "data: {\"peak\":0,\"available\":false}\n" {
		t.Fatal(line, err)
	}
	cancel()
	response.Body.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		f.p.audioLevels.Lock()
		count := len(f.p.audioLevels.readers)
		f.p.audioLevels.Unlock()
		if count == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("SSE abort retained host monitor")
		}
		time.Sleep(time.Millisecond)
	}
}
