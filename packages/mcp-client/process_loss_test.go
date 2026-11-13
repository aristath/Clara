package mcpclient

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
)

func TestStdioProcessLossRetainsSelectedGenerationWithoutReplayingCalls(t *testing.T) {
	for _, when := range []string{"before-call", "during-call", "after-result"} {
		t.Run(when, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			config, log := fixtureConfig(t, "selected")
			ownerFile := filepath.Join(t.TempDir(), "owner.json")
			config.Args = append(config.Args, "--owner="+ownerFile)
			pool := NewPool(ctx)
			t.Cleanup(pool.Shutdown)
			pool.Acquire("original", []Config{config})
			pool.Initial(ctx, "original")
			handles := pool.Snapshot("original").Handles
			if len(handles) != 1 {
				t.Fatal("Controlled MCP process did not start")
			}
			original := handles[0]
			if err := pool.RetainGeneration("invocation", original.Generation); err != nil {
				t.Fatal(err)
			}
			var owner struct{ Owner, Child int }
			data, err := storage.ReadFile(ownerFile)
			if err != nil || json.Unmarshal(data, &owner) != nil || owner.Owner != os.Getpid() {
				t.Fatal("Fixture process ownership was not established", err)
			}
			current := config
			current.Args = append(append([]string{}, config.Args[:len(config.Args)-1]...), "--owner="+filepath.Join(t.TempDir(), "replacement.json"))
			pool.Acquire("new-settings", []Config{current})
			pool.Initial(ctx, "new-settings")
			pool.Release("original")
			// Kill only the process identified by the original connection's fixture.
			selected := pool.Ensure(ctx, "invocation", "selected", true)
			if selected == nil {
				t.Fatal("Selected generation disappeared")
			}
			before := 0
			pending := make(chan error, 1)
			if when == "during-call" {
				go func() {
					_, err := pool.Call(ctx, selected.Generation, "delay", json.RawMessage(`{"ms":5000}`))
					pending <- err
				}()
				eventually(t, func() bool { data, _ := storage.ReadFile(log); return strings.Contains(string(data), "delay") })
				before = 1
			} else if when == "after-result" {
				result, err := pool.Call(ctx, selected.Generation, "echo", json.RawMessage(`{"accepted":true}`))
				if err != nil || result.Text != `{"accepted":true}` {
					t.Fatal(result, err)
				}
				before = 1
			}
			if err := syscall.Kill(owner.Child, syscall.SIGKILL); err != nil {
				t.Fatal(err)
			}
			if when == "during-call" {
				var failure *callFailure
				if err := <-pending; !errors.As(err, &failure) || !failure.uncertain {
					t.Fatal("Lost external reply was not uncertain", err)
				}
			}
			eventually(t, func() bool {
				handle := pool.Ensure(ctx, "invocation", "selected", true)
				return handle != nil && handle.ID != selected.ID
			})
			restored := pool.Snapshot("invocation").Handles[0]
			if restored.Generation != original.Generation {
				t.Fatal("Reconnection changed the selected generation")
			}
			data, _ = storage.ReadFile(log)
			if count := strings.Count(strings.TrimSpace(string(data)), "\n"); (len(data) == 0 && before != 0) || (len(data) > 0 && count+1 != before) {
				t.Fatal("Reconnection replayed an accepted call", string(data))
			}
			if result, err := pool.Call(ctx, restored.Generation, "echo", json.RawMessage(`{"healthy":true}`)); err != nil || result.Text != `{"healthy":true}` {
				t.Fatal(result, err)
			}
		})
	}
}
