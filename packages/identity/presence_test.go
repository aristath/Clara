package identity

import (
	"encoding/json"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
)

func presenceResult(t *testing.T, q map[string]any) map[string]any {
	t.Helper()
	data, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	var result map[string]any
	if err := json.Unmarshal(j.Encode(RunPresence(value.(*j.Object))), &result); err != nil {
		t.Fatal(err)
	}
	return result
}
func TestPresenceRequestsAndParallelPublication(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "presence")
	guard := presenceResult(t, map[string]any{"op": "prepare-write", "directory": directory, "text": "Café ready"})["result"]
	var group sync.WaitGroup
	for i := range 20 {
		group.Go(func() {
			reply := presenceResult(t, map[string]any{"op": "write", "directory": directory, "text": "Cafe\u0301\nready", "invocationId": strconv.Itoa(i), "at": 1000, "guard": guard})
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
		if reply := presenceResult(t, q); reply["error"] == nil {
			t.Fatalf("Damaged request accepted: %v", reply)
		}
	}
	after, err := os.ReadFile(filepath.Join(directory, files[0].Name()))
	if err != nil || string(before) != string(after) {
		t.Fatal("Damaged requests changed history")
	}
	if reply := presenceResult(t, map[string]any{"op": "list", "directory": directory}); reply["error"] != nil {
		t.Fatalf("Healthy request failed: %v", reply)
	}
}
