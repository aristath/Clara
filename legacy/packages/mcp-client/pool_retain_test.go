package mcpclient

import (
	"encoding/json"
	"strings"
	"testing"

	storage "github.com/aristath/go-storage"
)

func TestSelectedGenerationCannotBindToAnotherPoolLifetime(t *testing.T) {
	first, ctx, config, _ := fixturePool(t)
	original := first.Snapshot("lease").Handles[0]
	second := NewPool(ctx)
	t.Cleanup(second.Shutdown)
	second.Acquire("replacement", []Config{config})
	second.Initial(ctx, "replacement")
	if handles := second.Snapshot("replacement").Handles; len(handles) != 1 || handles[0].Generation == original.Generation {
		t.Fatal("a fresh MCP owner reused an earlier generation identity")
	}
	if _, err := second.Call(ctx, original.Generation, "echo", json.RawMessage(`{}`)); err == nil {
		t.Fatal("an earlier selected generation invoked a new owner's connection")
	}
}

func TestSelectedGenerationOutlivesItsCallerAndChangedSettings(t *testing.T) {
	pool, ctx, config, log := fixturePool(t)
	original := pool.Snapshot("lease").Handles[0]
	config.Args = append(config.Args, "replacement")
	pool.Acquire("new-settings", []Config{config})
	pool.Initial(ctx, "new-settings")
	current := pool.Snapshot("new-settings").Handles[0]
	if current.Generation == original.Generation {
		t.Fatal("Fixture did not replace the configured server")
	}
	if err := pool.RetainGeneration("tool-invocation", original.Generation); err != nil {
		t.Fatal(err)
	}
	// Retrying native preparation must not acquire another reference or let the
	// same operation identity switch to the newly configured connection.
	if err := pool.RetainGeneration("tool-invocation", original.Generation); err != nil {
		t.Fatal(err)
	}
	if err := pool.RetainGeneration("tool-invocation", current.Generation); err == nil {
		t.Fatal("Selected lease was redirected")
	}
	pool.Release("lease")
	if got := pool.Snapshot("tool-invocation").Handles; len(got) != 1 || got[0] != original {
		t.Fatal("Invocation lost the selected connection", got)
	}
	if got := pool.Snapshot("new-settings").Handles; len(got) != 1 || got[0] != current {
		t.Fatal("Borrowing a selected connection changed current settings", got)
	}
	if _, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{"source":"original"}`)); err != nil {
		t.Fatal(err)
	}
	data, err := storage.ReadFile(log)
	if err != nil || strings.Count(strings.TrimSpace(string(data)), "\n") != 0 || !strings.Contains(string(data), "original") {
		t.Fatal("Selected action was not issued exactly once", string(data), err)
	}
	// Existing owner checkpoint/restore also carries this borrowed lease.
	state := pool.State()
	restored := NewPool(ctx)
	t.Cleanup(restored.Shutdown)
	restored.Restore(&state)
	restored.Initial(ctx, "tool-invocation")
	if got := restored.Snapshot("tool-invocation").Handles; len(got) != 1 || got[0].Generation != original.Generation {
		t.Fatal("Owner replacement discarded the selected lease", got)
	}
	pool.Release("tool-invocation")
	if _, err := pool.Call(ctx, original.Generation, "echo", json.RawMessage(`{}`)); err == nil {
		t.Fatal("Acknowledged retired generation remained callable")
	}
	if err := pool.RetainGeneration("late-invocation", original.Generation); err == nil {
		t.Fatal("Closed selected generation silently reconnected")
	}
	if err := pool.RetainGeneration("missing", "not-a-generation"); err == nil {
		t.Fatal("Unknown selected generation was accepted")
	}
}
