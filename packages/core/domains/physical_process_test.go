package domains

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPhysicalProcessRetainsExactBinaryResultWithoutRepeatingFileEffect(t *testing.T) {
	lifetime, cancel := context.WithCancel(t.Context())
	calls := newPhysicalCalls(lifetime, func(ctx context.Context, input *j.Object, _ *physicalCall) *j.Object {
		return physicalProcess(ctx, objectValue(input.Get("effect")))
	})
	t.Cleanup(func() { cancel(); calls.running.Wait() })
	marker := filepath.Join(t.TempDir(), "accepted.txt")
	input := physicalTestInput("playbook-process")
	objectValue(input.Get("effect")).Set("request", j.New("file", "/bin/sh", "args", []any{"-c", `printf x >> "$1"; printf '\377\000α🐾'`, "--", marker}, "binary", true, "env", j.New("CONTROLLED_PHYSICAL_INPUT", "exact")))
	start := j.New("command", "start", "id", "original-process", "input", input)
	physicalTestRequest(t, calls, "user-1", start)
	deadline := time.Now().Add(5 * time.Second)
	var accepted *j.Object
	for {
		accepted = physicalTestRequest(t, calls, "user-1", j.New("command", "status", "id", "original-process"))
		if accepted.Get("status") == "done" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled process did not finish")
		}
		time.Sleep(time.Millisecond)
	}
	var output process.Result
	if err := decode(accepted.Get("value"), &output); err != nil || string(output.StdoutBytes) != "\xff\x00α🐾" || output.ExitCode == nil || *output.ExitCode != 0 {
		t.Fatal("native physical result lost its original binary bytes", err, j.Encode(accepted))
	}
	if !j.DeepEqual(accepted, physicalTestRequest(t, calls, "user-1", start)) {
		t.Fatal("replacement observer did not receive the original result")
	}
	data, err := os.ReadFile(marker)
	if err != nil || string(data) != "x" {
		t.Fatal("accepted process was dispatched again", string(data), err)
	}
	if physicalTestRequest(t, calls, "user-1", j.New("command", "ack", "id", "original-process", "receipt", accepted.Get("receipt"))).Get("status") != "missing" {
		t.Fatal("original process receipt did not settle")
	}
}
