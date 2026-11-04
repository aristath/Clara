package mcpclient

import (
	"context"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
)

func fixtureConfig(t *testing.T, name string) (Config, string) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	fixture, err := filepath.Abs("testdata/server.mjs")
	if err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(t.TempDir(), "calls.jsonl")
	return Config{Name: name, Command: node, Args: []string{fixture, log}}, log
}
func fixturePool(t *testing.T) (*Pool, context.Context, Config, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	config, log := fixtureConfig(t, "fixture")
	pool := NewPool(ctx)
	t.Cleanup(func() { cancel(); pool.Shutdown() })
	pool.Acquire("lease", []Config{config})
	pool.Initial(ctx, "lease")
	if got := pool.Snapshot("lease"); len(got.Handles) != 1 {
		t.Fatalf("Fixture unavailable: %+v", got)
	}
	return pool, ctx, config, log
}
func TestStdioResultsAndLargeImage(t *testing.T) {
	pool, ctx, _, log := fixturePool(t)
	handle := pool.Snapshot("lease").Handles[0]
	result, err := pool.Call(ctx, handle.Generation, "structured", json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "{\n  \"selected\": \"café α🐶\",\n  \"count\": 3\n}" {
		t.Fatalf("Structured result changed: %q", result.Text)
	}
	result, err = pool.Call(ctx, handle.Generation, "shot", json.RawMessage(`{"bytes":13631488}`))
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Images) != 1 || len(result.Images[0]) <= 16*1024*1024 {
		t.Fatal("Large image was lost or truncated")
	}
	result, err = pool.Call(ctx, handle.Generation, "shot", json.RawMessage(`{"unpadded":true}`))
	if err != nil || len(result.Images) != 1 || strings.HasSuffix(result.Images[0], "=") {
		t.Fatalf("Unpadded image lost: %+v %v", result, err)
	}
	data, err := storage.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if len(strings.Split(strings.TrimSpace(string(data)), "\n")) != 3 {
		t.Fatalf("Unexpected invocation count: %s", data)
	}
}
func TestLeasesReplacementAndControlRestore(t *testing.T) {
	pool, ctx, config, _ := fixturePool(t)
	original := pool.Snapshot("lease").Handles[0]
	title := "Changed"
	config.Title = &title
	pool.Acquire("second", []Config{config})
	pool.Initial(ctx, "second")
	if got := pool.Snapshot("second").Handles[0]; got != original {
		t.Fatal("Metadata-only change replaced connection")
	}
	config.Args = append(config.Args, "replacement")
	pool.Acquire("third", []Config{config})
	pool.Initial(ctx, "third")
	newHandle := pool.Snapshot("third").Handles[0]
	if newHandle.Generation == original.Generation {
		t.Fatal("Operational change reused old generation")
	}
	if _, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{"limit":3}`)); err != nil {
		t.Fatal(err)
	}
	pool.Release("lease")
	if len(pool.Snapshot("second").Handles) != 1 {
		t.Fatal("Another lease lost its connection")
	}
	state := pool.State()
	restored := NewPool(ctx)
	t.Cleanup(restored.Shutdown)
	restored.Restore(&state)
	restored.Initial(ctx, "second")
	if len(restored.Snapshot("second").Handles) != 1 {
		t.Fatal("Retired leased connection was not restored")
	}
	pool.Release("second")
	if len(pool.Snapshot("second").Handles) != 0 {
		t.Fatal("Released lease still has handles")
	}
	if _, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{}`)); err == nil {
		t.Fatal("Retired released generation remained callable")
	}
}

func TestSongyaInvocationMetadata(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	config, _ := fixtureConfig(t, "songya")
	pool := NewPool(ctx)
	defer pool.Shutdown()
	pool.Acquire("lease", []Config{config})
	pool.Initial(ctx, "lease")
	handles := pool.Snapshot("lease").Handles
	if len(handles) != 1 {
		t.Fatal("fixture unavailable")
	}
	ctx = context.WithValue(ctx, invocationKey{}, "run:call")
	result, err := pool.Call(ctx, handles[0].Generation, "echo", json.RawMessage(`{"showMetadata":true}`))
	if err != nil {
		t.Fatal(err)
	}
	var metadata map[string]string
	if err := json.Unmarshal([]byte(result.Text), &metadata); err != nil {
		t.Fatal(err)
	}
	if metadata["songya/request-key"] != "run:call" {
		t.Fatal("retry identity lost", result.Text)
	}
}
