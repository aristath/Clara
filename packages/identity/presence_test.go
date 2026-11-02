package identity

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
)

func presenceFrame(t *testing.T, q map[string]any) map[string]any {
	t.Helper()
	q["domain"] = "presence"
	input, err := json.Marshal(map[string]any{"id": "presence-test", "request": q})
	if err != nil {
		t.Fatal(err)
	}
	var output struct {
		ID    string
		Reply struct{ Value map[string]any }
	}
	if err = json.Unmarshal(Handle(input), &output); err != nil {
		t.Fatal(err)
	}
	if output.ID != "presence-test" {
		t.Fatal("Request identity changed")
	}
	return output.Reply.Value
}
func TestPresenceFramesAndParallelPublication(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "presence")
	guard := presenceFrame(t, map[string]any{"op": "prepare-write", "directory": directory, "text": "Café ready"})["result"]
	var group sync.WaitGroup
	for i := range 20 {
		group.Go(func() {
			reply := presenceFrame(t, map[string]any{"op": "write", "directory": directory, "text": "Cafe\u0301\nready", "invocationId": strconv.Itoa(i), "at": 1000, "guard": guard})
			if reply["error"] != nil {
				t.Errorf("Write failed: %v", reply)
			}
		})
	}
	group.Wait()
	files, err := os.ReadDir(directory)
	if err != nil || len(files) != 1 {
		t.Fatalf("Duplicate publication: %d %v", len(files), err)
	}
	before, err := os.ReadFile(filepath.Join(directory, files[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []map[string]any{
		{"op": "read", "directory": directory, "id": "../outside"},
		{"op": "write", "directory": directory, "text": "different", "invocationId": "other", "at": 2000},
		{"op": "write", "directory": directory, "text": " ", "invocationId": "blank", "guard": guard, "at": 1000},
	} {
		if reply := presenceFrame(t, q); reply["error"] == nil {
			t.Fatalf("Damaged request accepted: %v", reply)
		}
	}
	after, err := os.ReadFile(filepath.Join(directory, files[0].Name()))
	if err != nil || string(before) != string(after) {
		t.Fatal("Damaged requests changed history")
	}
	if reply := presenceFrame(t, map[string]any{"op": "list", "directory": directory}); reply["error"] != nil {
		t.Fatalf("Healthy request failed: %v", reply)
	}
}
