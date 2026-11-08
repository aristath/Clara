package playbooks

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Aging must never discard the current run, accepted output, uncertain intent
// or damaged state.
func TestCheckpointPruningKeepsUsefulAndDamagedState(t *testing.T) {
	directory := t.TempDir()
	now := time.Now()
	old := now.Add(-10 * 24 * time.Hour)
	for name, contents := range map[string]string{
		"orchestrator.old-run.json":     `{}`,
		"orchestrator.current-run.json": `{}`,
		"orchestrator.fresh-run.json":   `{}`,
		"state.json":                    `{}`,
		"orchestrator.uncertain.json":   `{"call:0:run":"started"}`,
		"orchestrator.completed.json":   `{"call:0":"retained output"}`,
		"orchestrator.damaged.json":     `unreadable checkpoint`,
	} {
		path := filepath.Join(directory, name)
		if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
		if name != "orchestrator.fresh-run.json" && name != "state.json" {
			if err := os.Chtimes(path, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := runStateRequest(j.New("op", "prune-checkpoints", "path", directory, "runId", "current-run", "now", float64(now.UnixMilli()))); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(directory, "orchestrator.old-run.json")); !os.IsNotExist(err) {
		t.Fatal("stale abandoned checkpoint retained", err)
	}
	for _, name := range []string{"orchestrator.current-run.json", "orchestrator.fresh-run.json", "state.json", "orchestrator.uncertain.json", "orchestrator.completed.json", "orchestrator.damaged.json"} {
		if _, err := os.Stat(filepath.Join(directory, name)); err != nil {
			t.Fatal("useful or unrelated state removed", name, err)
		}
	}
}

func TestCheckpointPruningLeavesMissingDirectoryAlone(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing")
	if _, err := runStateRequest(j.New("op", "prune-checkpoints", "path", path, "runId", "run", "now", float64(time.Now().UnixMilli()))); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("pruning created an absent workspace", err)
	}
}
