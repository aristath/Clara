package core

import (
	"context"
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
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMemoryWriteSurvivesCoreProcessLossWithoutNode(t *testing.T) {
	app, home, programs := t.TempDir(), t.TempDir(), t.TempDir()
	root := filepath.Join(home, ".clara")
	for _, directory := range []string{filepath.Join(app, "data"), filepath.Join(root, "shared"), filepath.Join(root, "users/user-1")} {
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
	defer unblock()
	var requests atomic.Int32
	var saved atomic.Bool
	backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-durable-memory", Version: "1"}, nil)
	backend.AddTool(&sdk.Tool{Name: "save_memory", InputSchema: map[string]any{"type": "object", "properties": map[string]any{"text": map[string]any{"type": "string"}, "user": map[string]any{"type": "string"}, "type_user": map[string]any{"type": "string"}}}}, func(ctx context.Context, request *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		if requests.Add(1) != 1 {
			t.Error("Core replacement submitted the accepted write again")
		} else {
			close(accepted)
		}
		args, err := j.Decode(request.Params.Arguments)
		if err != nil || obj(args).Get("text") != "Original memory α🐾" || obj(args).Get("user") != "user-1" || obj(args).Get("type_user") != "user-1" || request.Params.Meta["songya/request-key"] != "original-memory-key" {
			t.Error("Native recovery changed the accepted request", err)
		}
		select {
		case <-release:
		case <-ctx.Done():
			t.Error("Core loss cancelled accepted memory work")
			return nil, ctx.Err()
		}
		saved.Store(true)
		return &sdk.CallToolResult{StructuredContent: map[string]any{"data": map[string]any{"id": "m_original", "status": "committed"}}, Content: []sdk.Content{&sdk.TextContent{Text: "Committed"}}}, nil
	})
	endpoint := httptest.NewServer(sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil))
	t.Cleanup(func() { unblock(); endpoint.CloseClientConnections(); endpoint.Close() })
	for path, value := range map[string]any{
		filepath.Join(app, "data/runtime.json"):     j.New("server", j.New("hostname", "127.0.0.1", "port", 0, "defaultUserId", "user-1")),
		filepath.Join(root, "shared/settings.json"): j.New("mcpServers", []any{j.New("name", "songya", "transport", "http", "url", endpoint.URL)}, "memoryContext", j.New("enabled", false), "soulUpdate", j.New("enabled", false), "subconsciousEnabled", false),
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
	deadline := time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		_, err := callOwner(ctx, root, j.New("domain", "paths", "op", "defaultWorkspace", "user", "user-1"))
		cancel()
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Native owner did not start", err)
		}
		time.Sleep(time.Millisecond)
	}
	writeDone := make(chan error, 1)
	go func() {
		_, err := callOwner(t.Context(), root, j.New("domain", "memory-write", "callId", "original-write", "user", "user-1", "public", true, "args", j.New("text", "Original memory α🐾"), "callKey", "original-memory-key"))
		writeDone <- err
	}()
	select {
	case <-accepted:
	case err := <-writeDone:
		t.Fatal("Write returned before acceptance", err)
	case <-time.After(10 * time.Second):
		t.Fatal("Native write did not reach its controlled provider")
	}
	if err := first.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	<-writeDone
	unblock()
	start("replacement-core", "-test.run=^TestCoreClockHost$", "--", "--clock-host")
	owner := &url.URL{Scheme: "unix", Path: filepath.Join(root, "execution.sock")}
	deadline = time.Now().Add(10 * time.Second)
	for {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		observed, observeErr := CallLegacyEffect(ctx, owner, "", "domainObservations", "user-1", nil)
		physical, physicalErr := CallLegacyEffect(ctx, owner, "", "jobProvider", "user-1", j.New("command", "list"))
		cancel()
		pending := false
		frames, _ := obj(observed).Get("active").([]any)
		for _, value := range frames {
			pending = pending || obj(value).Get("domain") == "memory-write"
		}
		calls, _ := obj(physical).Get("calls").([]any)
		if observeErr == nil && physicalErr == nil && !pending && len(calls) == 0 && saved.Load() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Replacement did not settle the original write", observeErr, physicalErr, pending, len(calls))
		}
		time.Sleep(time.Millisecond)
	}
	if requests.Load() != 1 {
		t.Fatal("Accepted memory effect was repeated", requests.Load())
	}
}
