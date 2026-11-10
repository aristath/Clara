package core

import (
	"context"
	"fmt"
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

// Actual process loss with the same application startup and retained native
// role as production. No child can find Node or another program on PATH.
func TestNativeAutomationsSurviveCoreProcessLossAndDrainWithoutNode(t *testing.T) {
	app, home, noPrograms := t.TempDir(), t.TempDir(), t.TempDir()
	root := filepath.Join(home, ".clara")
	for _, path := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared"), filepath.Join(root, "users/user-1")} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	repository, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(repository, "data"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != "runtime.json" {
			if err := os.Symlink(filepath.Join(repository, "data", entry.Name()), filepath.Join(app, "data", entry.Name())); err != nil {
				t.Fatal(err)
			}
		}
	}
	accepted, release := make(chan struct{}), make(chan struct{})
	var requests atomic.Int32
	var releaseOnce sync.Once
	releaseModel := func() { releaseOnce.Do(func() { close(release) }) }
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/token-count" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"tokens":128,"contextWindow":200000}`)
			return
		}
		if requests.Add(1) != 1 {
			t.Error("Core process replacement resubmitted automation inference")
		}
		data, err := io.ReadAll(r.Body)
		if err != nil || r.Header.Get("X-Inference-Priority") != "background" || !strings.Contains(string(data), "Original automation α🐾") {
			t.Error("original background request changed", err, string(data))
		}
		close(accepted)
		<-release
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Retained original α🐾\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n")
	}))
	defer model.Close()
	defer releaseModel()
	for path, data := range map[string][]byte{
		filepath.Join(app, "data/runtime.json"):     []byte(`{"server":{"hostname":"127.0.0.1","port":0,"defaultUserId":"user-1"}}`),
		filepath.Join(root, "shared/settings.json"): j.Encode(j.New("defaultModel", "automation-model", "llmBaseUrl", model.URL+"/v1", "llmApiKey", "fixture", "mcpServers", []any{}, "memoryContext", j.New("enabled", false))),
	} {
		if err := os.WriteFile(path, data, 0600); err != nil {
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
		for _, entry := range os.Environ() {
			if !strings.HasPrefix(entry, "HOME=") && !strings.HasPrefix(entry, "PATH=") {
				command.Env = append(command.Env, entry)
			}
		}
		command.Env = append(command.Env, "HOME="+home, "PATH="+noPrograms)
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
			releaseModel()
			_ = command.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error(name, "did not settle the controlled fixture")
				_ = command.Process.Kill()
				<-done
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
	owner := &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}
	physical := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	until := func(check func() bool) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for !check() {
			if time.Now().After(deadline) {
				t.Fatal("native automation did not reach its expected boundary")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	until(func() bool {
		reply, err := callOwnerDomain(t.Context(), owner, j.New("domain", "playbook-queue", "command", "read"))
		return err == nil && obj(reply.Get("result")).Get("started") == true
	})
	scope := j.New("domain", "automations", "directory", filepath.Join(root, "users/user-1/automations"), "handle", "native", "userId", "user-1")
	automation := func(op string, fields *j.Object) (*j.Object, error) {
		reply, err := callOwnerDomain(t.Context(), owner, j.New("domain", "agenda", "request", scope.Copy().Merge(j.New("op", op)).Merge(fields)))
		if err != nil {
			return nil, err
		}
		inner := obj(obj(reply.Get("result")).Get("value"))
		if reply.Has("error") || inner.Has("error") {
			t.Error("native automation request failed", string(j.Encode(reply)))
		}
		return obj(inner.Get("value")), nil
	}
	modelRule, err := automation("ruleCreate", j.New("input", j.New("name", "Original model", "trigger", j.New("kind", "clara", "eventTypes", []any{"chat.finished"}), "action", j.New("kind", "ask_clara", "prompt", "Original automation α🐾"), "authority", "execution")))
	if err != nil || modelRule == nil {
		t.Fatal("could not create original rule", err)
	}
	_, err = automation("ruleCreate", j.New("input", j.New("name", "Healthy", "trigger", j.New("kind", "todo", "event", "created"), "action", j.New("kind", "notify", "title", "Healthy", "body", "Independent source continued"), "authority", "execution")))
	if err != nil {
		t.Fatal(err)
	}
	foreground := make(chan error, 1)
	go func() {
		_, err := automation("executionEvaluate", j.New("event", j.New("id", "held-original", "kind", "clara", "occurredAt", float64(time.Now().UnixMilli()), "payload", j.New("eventType", "chat.finished"))))
		foreground <- err
	}()
	select {
	case <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("original model request never reached the retained owner")
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	if err := <-foreground; err == nil {
		t.Fatal("killed Core unexpectedly returned a model result")
	}
	start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	until(func() bool {
		value, err := automation("ruleGet", j.New("id", modelRule.Get("id")))
		return err == nil && value != nil
	})
	todoRequest := j.New("domain", "agenda", "request", j.New("domain", "todos", "op", "create", "directory", filepath.Join(root, "shared/todos"), "input", j.New("title", "Healthy source")))
	var reply *j.Object
	for {
		reply, err = callOwnerDomain(t.Context(), owner, todoRequest)
		if err != nil || obj(reply.Get("next")) == nil {
			break
		}
		todoRequest = obj(reply.Get("next")).Copy().Merge(j.New("agenda", reply.Get("agenda"), "source", reply.Get("source")))
	}
	if err != nil || reply.Has("error") {
		t.Fatal("unrelated source did not remain writable", err, string(j.Encode(reply)))
	}
	notifications := filepath.Join(root, "users/user-1/chats/system_notifications.md")
	until(func() bool {
		data, _ := os.ReadFile(notifications)
		return strings.Contains(string(data), "Independent source continued")
	})
	stopped := make(chan error, 1)
	go func() {
		reply, err := callOwnerDomain(t.Context(), owner, j.New("domain", "execution-host", "command", "quiesce-background"))
		if err == nil && reply.Get("result") != true {
			err = fmt.Errorf("native background drain failed: %s", j.Encode(reply))
		}
		stopped <- err
	}()
	select {
	case err := <-stopped:
		t.Fatal("shutdown abandoned the original retained model", err)
	case <-time.After(20 * time.Millisecond):
	}
	releaseModel()
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("replacement runtime did not drain its original model")
	}
	run, err := automation("findRun", j.New("ruleId", modelRule.Get("id"), "eventId", "held-original"))
	if err != nil || run.Get("status") != "executed" || obj(run.Get("result")).Get("response") != "Retained original α🐾" || requests.Load() != 1 {
		t.Fatal("Core loss changed or repeated the accepted outcome", err, requests.Load(), string(j.Encode(run)))
	}
	data, err := os.ReadFile(notifications)
	if err != nil || strings.Count(string(data), "Retained original α🐾") != 1 {
		t.Fatal("Core replacement lost or repeated the original publication", err, string(data))
	}
	value, err := CallLegacyEffect(context.Background(), physical, "", "jobProvider", "user-1", j.New("command", "list"))
	calls, _ := obj(value).Get("calls").([]any)
	if err != nil || len(calls) != 0 {
		t.Fatal("settled model left a stranded physical receipt", err, string(j.Encode(value)))
	}
}
