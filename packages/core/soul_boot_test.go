package core

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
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
	identity "github.com/aristath/go-identity"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The application and retained executor have an empty executable PATH. Kill
// actual Core during the original summary, then reconnect through its operator
// API. No Node callback, real model or installed application store is available.
func TestSoulSurvivesCoreProcessLossWithoutNode(t *testing.T) {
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
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	var requests atomic.Int32
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/token-count":
			io.WriteString(w, `{"tokens":128,"contextWindow":200000}`)
			return
		case "/api/models":
			io.WriteString(w, `[{"id":"soul-model","context":200000}]`)
			return
		case "/api/aliases":
			io.WriteString(w, `[]`)
			return
		}
		data, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		value, err := j.Decode(data)
		if err != nil {
			t.Error(err)
			return
		}
		messages := obj(value).Get("messages").([]any)
		prompt := j.String(obj(messages[len(messages)-1]).Get("content"))
		index := requests.Add(1)
		text := "NO_CHANGE_WARRANTED: Existing identity remains useful"
		if index == 1 {
			if !strings.HasPrefix(prompt, "You are reviewing a set of user reactions") || r.Header.Get("X-Inference-Priority") != "background" {
				t.Error("SOUL lost its original request", r.Header, prompt[:min(80, len(prompt))])
			}
			close(accepted)
			select {
			case <-release:
			case <-r.Context().Done():
				t.Error("Core loss cancelled accepted summary")
				return
			}
			text = "Original retained summary α🐾"
		} else if index != 2 || !strings.Contains(prompt, "Original retained summary α🐾") {
			t.Error("SOUL repeated or changed accepted work", index)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: "+string(j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("content", text), "finish_reason", "stop")})))+"\n\ndata: [DONE]\n\n")
	}))
	defer model.Close()
	defer unblock()
	for path, data := range map[string][]byte{
		filepath.Join(app, "data/runtime.json"):     []byte(`{"server":{"hostname":"127.0.0.1","port":0,"defaultUserId":"user-1"}}`),
		filepath.Join(root, "shared/settings.json"): j.Encode(j.New("defaultModel", "soul-model", "llmBaseUrl", model.URL+"/v1", "mcpServers", []any{}, "memoryContext", j.New("enabled", false), "soulUpdate", j.New("enabled", false), "subconsciousEnabled", false)),
	} {
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	now := float64(time.Now().UnixMilli())
	messages := []any{}
	for id := 1; id <= 100; id++ {
		messages = append(messages, j.New("id", id, "session_id", "review", "role", "assistant", "state", "final", "created_at", now, "finalized_at", now, "content", conversations.NormalizeContent("Original α🐾"), "reaction", "heart", "reaction_created_at", now))
	}
	chat := j.New("metadata", j.New("format", 2, "id", "review", "name", "Reactions", "name_source", "manual", "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", j.New()), "messages", messages)
	if _, err := conversations.Write(filepath.Join(root, "users/user-1/chats"), chat, true, "", ""); err != nil {
		t.Fatal(err)
	}
	s := identity.Store{UsersRoot: filepath.Join(root, "users"), User: "user-1", DefaultUser: "user-1", Now: int64(now)}
	plan, err := s.Prepare(identity.Request{Action: "save-definition", Target: "soul", Expected: 0, Definition: identity.CoreDefinition("Original identity")})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.Publish(plan, false); err != nil {
		t.Fatal(err)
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
	q := j.New("command", "start", "user", "user-1", "callId", "original-soul")
	deadline := time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		_, err := SoulCommand(ctx, root, q)
		cancel()
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Native SOUL admission unavailable", err)
		}
		time.Sleep(time.Millisecond)
	}
	select {
	case <-accepted:
	case <-time.After(10 * time.Second):
		t.Fatal("Manual SOUL did not run while scheduled reviews were disabled")
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	unblock()
	start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	deadline = time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		reply, err := SoulCommand(ctx, root, q.Copy().Merge(j.New("command", "status")))
		cancel()
		if err == nil && reply.Get("ready") == true {
			outcome := obj(reply.Get("result"))
			result := obj(outcome.Get("result"))
			if outcome.Has("error") || result.Get("status") != "no-change" || requests.Load() != 2 {
				t.Fatal("Replacement lost or repeated accepted results", outcome, requests.Load())
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Retained review did not recover", err, reply)
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := SoulCommand(t.Context(), root, q.Copy().Merge(j.New("command", "ack"))); err != nil {
		t.Fatal(err)
	}
	record, err := conversations.Read(filepath.Join(root, "users/user-1/chats"), "review")
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range obj(record.Get("chat")).Get("messages").([]any) {
		if obj(v).Get("reaction_processed") != true {
			t.Fatal("Original reaction was not acknowledged")
		}
	}
	read, err := s.Read("soul", "user-1")
	if err != nil || read.Version != 1 || read.Content != "Original identity" {
		t.Fatal("No-change rewrote identity", read, err)
	}
}
