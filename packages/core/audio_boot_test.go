package core

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeAudioRetainsAcceptedResultThroughCoreLossAndLostReplyWithoutNode(t *testing.T) {
	app, home, programs := t.TempDir(), t.TempDir(), t.TempDir()
	root := filepath.Join(home, ".clara")
	for _, directory := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared"), filepath.Join(root, "users/user-1")} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	accepted, release := make(chan struct{}), make(chan struct{})
	articleAccepted := make(chan struct{})
	var articleRequests atomic.Int32
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var requests atomic.Int64
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/articles/read" {
			if articleRequests.Add(1) != 1 {
				t.Error("Core loss repeated article request")
			} else {
				close(articleAccepted)
			}
			select {
			case <-release:
			case <-r.Context().Done():
				t.Error("Core loss cancelled accepted article")
				return
			}
			authJSON(w, 200, j.New("ok", true, "summary", "Original accepted article α🐾"))
			return
		}
		if r.URL.Path != "/v1/audio/speech/prepare" {
			http.NotFound(w, r)
			return
		}
		data, err := io.ReadAll(r.Body)
		value, decodeErr := j.Decode(data)
		input := obj(value)
		if err != nil || decodeErr != nil || input.Get("input") != "Original accepted words α🐾" || input.Get("mode") != "custom" {
			t.Error("native audio changed its original request", err, input)
		}
		if requests.Add(1) == 1 {
			close(accepted)
		} else {
			t.Error("lost observer repeated speech preparation")
		}
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("Core loss cancelled accepted audio work")
			return
		}
		authJSON(w, 200, j.New("input", input))
	}))
	t.Cleanup(func() { unblock(); backend.CloseClientConnections(); backend.Close() })
	for path, value := range map[string]any{
		filepath.Join(app, "data/runtime.json"):     j.New("server", j.New("hostname", "127.0.0.1", "port", 0, "defaultUserId", "user-1"), "services", j.New("ttsBaseUrl", backend.URL), "media", j.New("ttsTimeoutMs", 10000), "audio", j.New("wakeRoot", programs)),
		filepath.Join(app, "data/audio.json"):       j.New("baseURL", backend.URL, "model", "fixture/model", "cacheDir", filepath.Join(programs, "cache")),
		filepath.Join(root, "shared/settings.json"): j.New("activityHeartbeatMs", 100, "llmBaseUrl", backend.URL+"/v1", "defaultModel", "controlled-model", "mcpServers", []any{}, "memoryContext", j.New("enabled", false), "soulUpdate", j.New("enabled", false), "subconsciousEnabled", false),
	} {
		if err := os.WriteFile(path, j.Encode(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	start := func(name string, args ...string) (*exec.Cmd, <-chan error) {
		t.Helper()
		command := exec.Command(executable, args...)
		command.Dir = app
		for _, value := range os.Environ() {
			if !strings.HasPrefix(value, "HOME=") && !strings.HasPrefix(value, "PATH=") {
				command.Env = append(command.Env, value)
			}
		}
		command.Env = append(command.Env, "HOME="+home, "PATH="+programs)
		log, err := os.Create(filepath.Join(app, name+".log"))
		if err != nil {
			t.Fatal(err)
		}
		command.Stdout, command.Stderr = log, log
		if err := command.Start(); err != nil {
			log.Close()
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- command.Wait(); log.Close(); close(done) }()
		t.Cleanup(func() {
			unblock()
			command.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				command.Process.Kill()
				<-done
				t.Error(name, "did not settle")
			}
			if t.Failed() {
				data, _ := os.ReadFile(filepath.Join(app, name+".log"))
				t.Log(name, string(data))
			}
		})
		return command, done
	}
	execution, executionDone := start("execution", "--execution-provider")
	first, firstDone := start("first-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	input := j.New("domain", "audio-application", "user", "user-1", "callId", "original-audio", "op", "speech-prepare", "input", j.New("input", "Original accepted words α🐾", "mode", "custom", "language", "English"))
	deadline := time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		_, err := callOwner(ctx, root, input)
		cancel()
		select {
		case <-accepted:
			goto retained
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("native audio did not reach its controlled provider", err)
		}
		time.Sleep(time.Millisecond)
	}

retained:
	// These application clients share the same real Core-loss boundary. There
	// is no Node executable or legacy listener available to either native child.
	heartbeat := func(pid int) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for {
			reply, err := callOwner(t.Context(), root, j.New("domain", "activity", "user", "user-1", "request", j.New("command", "recent")))
			if err == nil {
				if rows, ok := reply.Get("result").([]any); ok {
					for _, value := range rows {
						event := obj(obj(value).Get("event"))
						if event.Get("type") == "system.heartbeat" && event.Get("runtime") == "go" && event.Get("pid") == float64(pid) {
							return
						}
					}
				}
			}
			if time.Now().After(deadline) {
				t.Fatal("Native lifecycle did not recover", pid, reply, err)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	heartbeat(first.Process.Pid)
	articleOwner := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	articleStart := j.New("command", "start", "id", "original-article", "input", j.New("operation", "tool-effect", "job", j.New("id", "article-job", "callId", "article-call", "owner", j.New("userId", "user-1", "runId", "article-run")), "effect", j.New("kind", "url-summarizer", "baseURL", backend.URL, "body", j.New("url", "https://example.test/article", "includeContent", true))))
	if _, err := CallLegacyEffect(t.Context(), articleOwner, "", "jobProvider", "user-1", articleStart); err != nil {
		t.Fatal(err)
	}
	select {
	case <-articleAccepted:
	case <-time.After(time.Second):
		t.Fatal("Native article request did not start")
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	unblock()
	replacement, replacementDone := start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	deadline = time.Now().Add(10 * time.Second)
	var result *j.Object
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		reply, err := callOwner(ctx, root, input)
		cancel()
		if err == nil && reply.Get("next") == nil {
			result = reply
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement did not return the original audio result", reply, err)
		}
		time.Sleep(time.Millisecond)
	}
	if obj(result.Get("result")).Get("input") != "Original accepted words α🐾" || requests.Load() != 1 {
		t.Fatal("accepted audio changed across process loss", string(j.Encode(result)), requests.Load())
	}
	heartbeat(replacement.Process.Pid)
	article, err := CallLegacyEffect(t.Context(), articleOwner, "", "jobProvider", "user-1", articleStart)
	if err != nil || obj(obj(obj(article).Get("value")).Get("body")).Get("summary") != "Original accepted article α🐾" || articleRequests.Load() != 1 {
		t.Fatal("Article response was not retained through Core loss", article, err)
	}
	if _, err := CallLegacyEffect(t.Context(), articleOwner, "", "jobProvider", "user-1", j.New("command", "ack", "id", "original-article", "receipt", obj(article).Get("receipt"))); err != nil {
		t.Fatal(err)
	}
	// Lose the terminal reply too: the earlier request still resolves to the
	// retained outcome, even if a reconnect sends different request data.
	replay, err := callOwner(t.Context(), root, input.Copy().Merge(j.New("input", j.New("input", "Do not generate this"))))
	if err != nil || !j.DeepEqual(replay.Get("result"), result.Get("result")) || replay.Get("next") != nil || requests.Load() != 1 {
		t.Fatal("lost terminal reply repeated accepted audio", replay, err, requests.Load())
	}
	owner := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	if _, err := CallLegacyEffect(t.Context(), owner, "", "domainObservations", "user-1", j.New("settled", "original-audio")); err != nil {
		t.Fatal(err)
	}
	physical, err := CallLegacyEffect(t.Context(), owner, "", "jobProvider", "user-1", j.New("command", "list"))
	if err != nil {
		t.Fatal("recovered audio left an unacknowledged physical receipt", physical, err)
	}
	for _, value := range obj(physical).Get("calls").([]any) {
		if obj(value).Get("id") == "original-audio" {
			t.Fatal("recovered audio left its physical receipt unacknowledged", string(j.Encode(physical)))
		}
	}

	// Sound preparation and its accepted outcome use the same retained lifetime.
	// Kill the real Core while its decoder is held, then recover and acknowledge
	// the original result without decoding or playing twice.
	library := filepath.Join(app, "data/female-sounds/expressions")
	if err := os.MkdirAll(library, 0700); err != nil {
		t.Fatal(err)
	}
	sample, err := os.ReadFile("../../data/female-sounds/expressions/v1-laugh-short-01.opus")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(library, "v1-laugh-short-01.opus"), sample, 0600); err != nil {
		t.Fatal(err)
	}
	devices, err := os.ReadFile("../audio-transcription/host/testdata/devices.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(programs, "devices.json"), devices, 0600); err != nil {
		t.Fatal(err)
	}
	program := `#!/usr/bin/python3
import json,os,pathlib,sys,time
root=pathlib.Path(__file__).parent
name=pathlib.Path(sys.argv[0]).name
if name=='ffmpeg':
 (root/'decoder-pid').write_text(str(os.getpid()))
 with (root/'decodes').open('a') as f:f.write('decode\n')
 while (root/'hold-decode').exists():time.sleep(.005)
 sys.stdout.buffer.write(b'\x00\x40'*480)
elif name=='pactl':
 args=sys.argv[1:];data=json.loads((root/'devices.json').read_text())
 if args[0] in ('get-default-source','get-default-sink'):print('jabra')
 elif args[-1] in ('sources','sinks'):print(json.dumps(data[args[-1]]))
 elif args[-1] in ('modules','sink-inputs'):print('[]')
 elif args[0]=='load-module':print('42')
elif name=='paplay':
 with (root/'plays').open('a') as f:f.write(json.dumps(sys.argv[-1])+'\n')
`
	for _, name := range []string{"ffmpeg", "pactl", "paplay"} {
		if err := os.WriteFile(filepath.Join(programs, name), []byte(program), 0700); err != nil {
			t.Fatal(err)
		}
	}
	config := j.New("appRoot", app, "audioConfigPath", filepath.Join(app, "data/audio.json"), "wakeRoot", programs)
	sound := func(op string, fields ...any) *j.Object {
		t.Helper()
		value, err := CallLegacyEffect(t.Context(), owner, "", "sounds", "user-1", j.New("op", op, "config", config).Merge(j.New(fields...)))
		if err != nil || obj(value).Has("error") {
			t.Fatal(op, value, err)
		}
		return obj(value)
	}
	catalog := obj(sound("load").Get("result"))
	obj(catalog.Get("recordings").([]any)[0]).Merge(j.New("name", "laugh", "enabled", true))
	prepared := sound("prepare-save", "value", catalog).Get("result")
	sound("publish", "plan", prepared)
	gate := filepath.Join(programs, "hold-decode")
	if err := os.WriteFile(gate, nil, 0600); err != nil {
		t.Fatal(err)
	}
	count := func(name string) int {
		data, _ := os.ReadFile(filepath.Join(programs, name))
		return strings.Count(string(data), "\n")
	}
	soundInput := j.New("domain", "audio-application", "user", "user-1", "callId", "original-sound", "effect", j.New("kind", "sound", "method", "play", "sequence", "laugh", "config", config, "settings", j.New("audioOutputDevices", []any{"jabra"})))
	deadline = time.Now().Add(10 * time.Second)
	for count("decodes") == 0 {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		_, err = callOwner(ctx, root, soundInput)
		cancel()
		if time.Now().After(deadline) {
			t.Fatal("sound did not reach its decoder", err)
		}
		time.Sleep(time.Millisecond)
	}
	state, err := CallLegacyEffect(t.Context(), owner, "", "audioState", "user-1", nil)
	if err != nil || obj(state).Get("active").(float64) <= 0 {
		t.Fatal("blocked sound preparation appeared idle", state, err)
	}
	if err := replacement.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-replacementDone
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	current, currentDone := start("sound-replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	deadline = time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		reply, err := callOwner(ctx, root, soundInput)
		cancel()
		if err == nil && reply.Get("next") == nil {
			result = reply
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("replacement lost prepared sound", reply, err)
		}
		time.Sleep(time.Millisecond)
	}
	if result.Has("error") || obj(result.Get("result")).Get("durationSeconds") != .01 || count("decodes") != 1 || count("plays") != 1 {
		t.Fatal("sound changed or repeated across Core loss", result, count("decodes"), count("plays"))
	}
	paths, err := os.ReadFile(filepath.Join(programs, "plays"))
	if err != nil {
		t.Fatal(err)
	}
	path, err := j.Decode([]byte(strings.TrimSpace(string(paths))))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path.(string)); !os.IsNotExist(err) {
		t.Fatal("acknowledged sound retained its temporary WAV", path, err)
	}
	replay, err = callOwner(t.Context(), root, soundInput.Copy().Merge(j.New("effect", j.New("kind", "sound", "method", "play", "sequence", "missing"))))
	if err != nil || replay.Get("next") != nil || !j.DeepEqual(replay.Get("result"), result.Get("result")) || count("decodes") != 1 || count("plays") != 1 {
		t.Fatal("lost sound reply repeated or changed playback", replay, err)
	}
	if _, err := CallLegacyEffect(t.Context(), owner, "", "domainObservations", "user-1", j.New("settled", "original-sound")); err != nil {
		t.Fatal(err)
	}
	// The original phone cue shares this surviving native execution lifetime.
	// A lost Core and a lost final reply must not notify the phone twice.
	phoneAccepted, phoneRelease := make(chan struct{}), make(chan struct{})
	var phoneOnce sync.Once
	unblockPhone := func() { phoneOnce.Do(func() { close(phoneRelease) }) }
	defer unblockPhone()
	var cues atomic.Int64
	phone := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/attention" || r.Header.Get("Authorization") != "Bearer controlled-display-token-at-least-32-characters" {
			t.Error("Phone authentication or target changed")
		}
		data, _ := io.ReadAll(r.Body)
		if !strings.Contains(string(data), "Original phone cue") {
			t.Error("Phone cue changed", string(data))
		}
		if cues.Add(1) == 1 {
			close(phoneAccepted)
		} else {
			t.Error("Core loss repeated the cue")
		}
		select {
		case <-phoneRelease:
		case <-r.Context().Done():
			t.Error("Core loss cancelled accepted phone work")
			return
		}
		authJSON(w, 200, j.New("online", true, "attention", j.New("id", "original-phone-cue", "acknowledged", false)))
	}))
	t.Cleanup(func() { unblockPhone(); phone.CloseClientConnections(); phone.Close() })
	if err := os.WriteFile(filepath.Join(root, "shared/phone-display.json"), j.Encode(j.New("url", phone.URL, "token", "controlled-display-token-at-least-32-characters")), 0600); err != nil {
		t.Fatal(err)
	}
	phoneInput := j.New("domain", "display-application", "op", "perform", "name", "display_attention", "user", "user-1", "callId", "original-phone", "args", j.New("message", "Original phone cue"))
	deadline = time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		_, err := callOwner(ctx, root, phoneInput)
		cancel()
		select {
		case <-phoneAccepted:
			goto phoneRetained
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("Phone did not reach controlled transport", err)
		}
		time.Sleep(time.Millisecond)
	}
phoneRetained:
	if err := current.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-currentDone
	unblockPhone()
	current, currentDone = start("phone-replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	deadline = time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		reply, err := callOwner(ctx, root, phoneInput)
		cancel()
		if err == nil && reply.Get("next") == nil {
			result = reply
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Replacement lost accepted phone cue", reply, err)
		}
		time.Sleep(time.Millisecond)
	}
	if result.Has("error") || obj(obj(result.Get("result")).Get("attention")).Get("id") != "original-phone-cue" || cues.Load() != 1 {
		t.Fatal("Phone outcome changed through process loss", result, cues.Load())
	}
	replay, err = callOwner(t.Context(), root, phoneInput.Copy().Merge(j.New("args", j.New("message", "Do not repeat"))))
	if err != nil || replay.Get("next") != nil || !j.DeepEqual(replay.Get("result"), result.Get("result")) || cues.Load() != 1 {
		t.Fatal("Lost reply repeated phone cue", replay, err, cues.Load())
	}
	if _, err := CallLegacyEffect(t.Context(), owner, "", "domainObservations", "user-1", j.New("settled", "original-phone")); err != nil {
		t.Fatal(err)
	}
	if err := current.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-currentDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("settled Core did not stop")
	}

	// The current execution host, rather than the retired sounds worker, owns
	// decoder cancellation and parent-death cleanup. Independent queries still
	// work while a decoder is blocked.
	for index, mode := range []string{"cancel", "parent-death"} {
		if err := os.WriteFile(gate, nil, 0600); err != nil {
			t.Fatal(err)
		}
		id := "blocked-sound-" + mode
		value, err := CallLegacyEffect(t.Context(), owner, "", "jobProvider", "user-1", j.New("command", "start", "id", id, "input", j.New("operation", "tool-effect", "job", j.New("owner", j.New("userId", "user-1")), "effect", j.New("kind", "sound", "method", "preview", "sequence", "laugh", "config", config))))
		if err != nil {
			t.Fatal(value, err)
		}
		deadline = time.Now().Add(5 * time.Second)
		for count("decodes") < index+2 {
			if time.Now().After(deadline) {
				t.Fatal("decoder did not start", mode)
			}
			time.Sleep(time.Millisecond)
		}
		pidBytes, err := os.ReadFile(filepath.Join(programs, "decoder-pid"))
		if err != nil {
			t.Fatal(err)
		}
		pid, err := strconv.Atoi(string(pidBytes))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
		if sound("duration", "value", "1s").Get("result") != float64(1000) {
			t.Fatal("blocked decoding prevented independent queries")
		}
		if mode == "cancel" {
			if _, err := CallLegacyEffect(t.Context(), owner, "", "jobProvider", "user-1", j.New("command", "cancel", "id", id)); err != nil {
				t.Fatal(err)
			}
			deadline = time.Now().Add(5 * time.Second)
			for {
				value, err := CallLegacyEffect(t.Context(), owner, "", "jobProvider", "user-1", j.New("command", "status", "id", id))
				if err == nil && obj(value).Get("status") == "done" {
					if obj(value).Get("failure") == nil {
						t.Fatal("cancelled decoding reported success", value)
					}
					if _, err := CallLegacyEffect(t.Context(), owner, "", "jobProvider", "user-1", j.New("command", "ack", "id", id, "receipt", obj(value).Get("receipt"))); err != nil {
						t.Fatal(err)
					}
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("cancelled sound did not settle", value, err)
				}
				time.Sleep(time.Millisecond)
			}
		} else {
			if err := execution.Process.Kill(); err != nil {
				t.Fatal(err)
			}
			<-executionDone
		}
		deadline = time.Now().Add(3 * time.Second)
		for {
			data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
			end := strings.LastIndex(string(data), ") ")
			if os.IsNotExist(err) || err == nil && end >= 0 && strings.HasPrefix(string(data)[end+2:], "Z ") {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("decoder survived " + mode)
			}
			time.Sleep(time.Millisecond)
		}
	}
}
