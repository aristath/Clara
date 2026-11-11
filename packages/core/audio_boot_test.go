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
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	var requests atomic.Int64
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		filepath.Join(root, "shared/settings.json"): j.New("llmBaseUrl", backend.URL+"/v1", "defaultModel", "controlled-model", "mcpServers", []any{}, "memoryContext", j.New("enabled", false), "soulUpdate", j.New("enabled", false), "subconsciousEnabled", false),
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
	start("execution", "--execution-provider")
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
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	unblock()
	start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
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
}
