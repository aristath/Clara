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

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Kill the actual Core process during an accepted private stream. The retained
// native role owns its HTTP connection, callbacks and result; neither process
// can find Node or any other executable on PATH.
func TestNativeThinkingSurvivesCoreProcessLossWithoutNode(t *testing.T) {
	app, home, programs := t.TempDir(), t.TempDir(), t.TempDir()
	root := filepath.Join(home, ".clara")
	for _, directory := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared"), filepath.Join(root, "users/user-1/chats")} {
		if err := os.MkdirAll(directory, 0700); err != nil {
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
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/token-count":
			io.WriteString(w, `{"tokens":128,"contextWindow":200000}`)
			return
		case "/api/models":
			io.WriteString(w, `[{"id":"thinking-model","context":200000}]`)
			return
		case "/api/aliases":
			io.WriteString(w, `[]`)
			return
		}
		data, err := io.ReadAll(r.Body)
		if requests.Add(1) != 1 || err != nil || r.URL.Path != "/v1/chat/completions" || r.Header.Get("X-Inference-Priority") != "background" || !strings.Contains(string(data), "Original private thought") {
			t.Error("Accepted private request changed or repeated", err, r.URL.Path, string(data), r.Header)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Original private prefix \"}}]}\n\n")
		w.(http.Flusher).Flush()
		close(accepted)
		select {
		case <-release:
		case <-r.Context().Done():
			t.Error("Core process loss cancelled retained model work")
			return
		}
		io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"retained tail α🐾\",\"tool_calls\":[{\"index\":0,\"id\":\"finish-private\",\"type\":\"function\",\"function\":{\"name\":\"inner_thought_terminate\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n")
	}))
	defer model.Close()
	defer unblock()
	for path, data := range map[string][]byte{
		filepath.Join(app, "data/runtime.json"): []byte(`{"server":{"hostname":"127.0.0.1","port":0,"defaultUserId":"user-1"}}`),
		filepath.Join(root, "CONTEXT.md"):       []byte("Native private context {{CHAT_MESSAGES}}"),
		filepath.Join(root, "shared/settings.json"): j.Encode(j.New("defaultModel", "thinking-model", "llmBaseUrl", model.URL+"/v1", "llmApiKey", "fixture", "mcpServers", []any{}, "memoryContext", j.New("enabled", false),
			"autonomy", j.New("generic", j.New("enabled", false), "user", j.New("enabled", false)))),
	} {
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	now := float64(time.Now().UnixMilli())
	sourceDirectory, privateDirectory := filepath.Join(root, "users/user-1/chats"), filepath.Join(root, "users/clara/chats")
	source := j.New("metadata", j.New("format", float64(2), "id", "origin", "name", "Source", "name_source", "manual", "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", j.New()),
		"messages", []any{j.New("id", float64(1), "session_id", "origin", "role", "assistant", "state", "final", "created_at", now, "finalized_at", now,
			"content", j.New("version", float64(1), "parts", []any{j.New("type", "tool_call", "id", "private-call", "name", "inner_thought_start", "args", j.New("content", "Original private thought"))}))})
	if _, err := conversations.Write(sourceDirectory, source, true, "", ""); err != nil {
		t.Fatal(err)
	}
	var owner conversations.Owner
	fields := j.New("op", "autonomy", "action", "thought", "directory", privateDirectory, "sourceDirectory", sourceDirectory, "userId", "user-1", "sessionId", "origin", "messageId", float64(1), "invocationId", "source-run:private-call", "content", "Original private thought", "now", now)
	var thought string
	for _, command := range []string{"prepare-start", "start"} {
		reply := owner.Call(fields.Copy().Merge(j.New("command", command)), nil)
		value := obj(reply.Get("value"))
		if reply.Has("error") || value.Has("error") {
			t.Fatal("Native fixture thought admission failed", string(j.Encode(reply)))
		}
		if command == "start" {
			thought = j.String(value.Get("value"))
		}
	}
	before, err := os.ReadFile(filepath.Join(sourceDirectory, "origin.md"))
	if err != nil || thought == "" {
		t.Fatal(err, thought)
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
			_ = command.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error(name, "did not settle")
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
	physical := &url.URL{Scheme: "unix", Path: filepath.Join(root, ExecutionSocketName)}
	observe := func() (*j.Object, error) {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		value, err := CallLegacyEffect(ctx, physical, "", "domainObservations", "clara", nil)
		return obj(value), err
	}
	select {
	case <-accepted:
	case <-time.After(10 * time.Second):
		t.Fatal("Native application startup did not execute its private thought")
	}
	var originalRun *j.Object
	deadline := time.Now().Add(10 * time.Second)
	for originalRun == nil {
		value, err := observe()
		if err == nil {
			for _, row := range value.Get("liveRuns").([]any) {
				run := obj(row)
				if run.Get("userId") == "clara" && run.Get("sessionId") == thought && run.Get("assistantContent") == "Original private prefix " {
					originalRun = run
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("Original prefix did not reach retained publication", err)
		}
		time.Sleep(time.Millisecond)
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	unblock()
	start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	core := &url.URL{Scheme: "unix", Path: filepath.Join(root, OwnerSocketName)}
	deadline = time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		reply, err := callOwnerDomain(ctx, core, j.New("domain", "conversations", "user", "clara", "request", j.New("op", "autonomy", "action", "thought", "command", "state", "directory", privateDirectory, "id", thought)))
		cancel()
		if err == nil && obj(obj(reply.Get("value")).Get("value")).Get("status") == "terminated" {
			observed, err := observe()
			if err == nil {
				settled := false
				for _, row := range observed.Get("liveRuns").([]any) {
					run := obj(row)
					if run.Get("id") == originalRun.Get("id") && run.Get("status") == "done" && run.Get("assistantMessageId") == originalRun.Get("assistantMessageId") {
						settled = true
					}
				}
				for _, row := range observed.Get("active").([]any) {
					if obj(row).Get("runId") == originalRun.Get("id") {
						settled = false
					}
				}
				if settled {
					break
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("Replacement did not resume and terminate the original thought", err, string(j.Encode(reply)))
		}
		time.Sleep(5 * time.Millisecond)
	}
	private, err := conversations.Read(privateDirectory, thought)
	if err != nil || requests.Load() != 1 || strings.Count(string(j.Encode(private)), "Original private prefix retained tail α🐾") != 1 {
		t.Fatal("Process recovery lost or duplicated private output", err, requests.Load(), string(j.Encode(private)))
	}
	after, err := os.ReadFile(filepath.Join(sourceDirectory, "origin.md"))
	if err != nil || string(before) != string(after) {
		t.Fatal("Private recovery produced unsolicited source output", err)
	}
}
