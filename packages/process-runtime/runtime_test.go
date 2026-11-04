package process

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestCapturedPredecessor(t *testing.T) {
	raw, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Commands []struct {
			Name    string
			Command string
			Options struct {
				Cwd       string
				Env       map[string]any
				TimeoutMs float64
			}
			Result Result
		}
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, c := range fixture.Commands {
		t.Run(c.Name, func(t *testing.T) {
			result := testCommand(context.Background(), Request{Command: c.Command, Cwd: c.Options.Cwd, Env: c.Options.Env, TimeoutMs: c.Options.TimeoutMs}, func(Event) bool { return true })
			if !reflect.DeepEqual(result, c.Result) {
				t.Fatalf("got %#v, expected %#v", result, c.Result)
			}
		})
	}
}

func TestCancelRetainsOutputAndStopsIgnoringDescendants(t *testing.T) {
	root := t.TempDir()
	ready := filepath.Join(root, "ready")
	late := filepath.Join(root, "late")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan Result, 1)
	go func() {
		result <- testCommand(ctx, Request{Command: `printf retained; python3 -c 'import os,signal,time; from pathlib import Path; signal.signal(signal.SIGTERM,signal.SIG_IGN); Path("` + ready + `").touch(); time.sleep(1); Path("` + late + `").touch()' & wait`}, func(Event) bool { return true })
	}()
	waitFor(t, func() bool { _, err := os.Stat(ready); return err == nil })
	cancel()
	select {
	case r := <-result:
		if !r.Cancelled || r.Stdout != "retained" || r.ExitCode != nil {
			t.Fatal(r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Cancellation did not finish")
	}
	time.Sleep(1100 * time.Millisecond)
	if _, err := os.Stat(late); !os.IsNotExist(err) {
		t.Fatal("Descendant continued after cancellation")
	}
}
func TestCaptureOverflow(t *testing.T) {
	r := testCommand(context.Background(), Request{Command: `python3 -c 'import sys;sys.stdout.write("x" * (9 * 1024 * 1024))'`}, func(Event) bool { return true })
	if len(r.Stdout) != captureLimit || r.ExitCode != nil || r.Stderr != "Command output exceeded 8 MiB" {
		t.Fatalf("Invalid overflow result: bytes=%d, exit=%v, error=%s", len(r.Stdout), r.ExitCode, r.Stderr)
	}
}
func waitFor(t *testing.T, ready func() bool) {
	t.Helper()
	end := time.Now().Add(5 * time.Second)
	for !ready() {
		if time.Now().After(end) {
			t.Fatal("Condition did not become true")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestEquivalentNumericControls(t *testing.T) {
	for _, value := range []any{float64(101), "101", " 101 ", "1.01e2", "0x65"} {
		if dimension(value, 80) != 101 {
			t.Fatalf("Unrecognized dimension: %v", value)
		}
	}
	for _, value := range []any{nil, "invalid", float64(1), float64(1001), true} {
		if dimension(value, 80) != 80 {
			t.Fatalf("Invalid fallback for %v", value)
		}
	}
	result := testCommand(context.Background(), Request{Command: "sleep 20", TimeoutMs: "25"}, func(Event) bool { return true })
	if !result.TimedOut || result.ExitCode != nil {
		t.Fatalf("Equivalent numeric timeout failed: %#v", result)
	}
}

func TestCleanupCannotUseAChangedProcessIdentity(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	checked := false
	testCommand(ctx, Request{Command: "sleep 20"}, func(e Event) bool {
		if e.Type == "started" {
			checked = true
			if err := Cleanup(e.PID, "not-the-recorded-start"); err == nil {
				t.Error("Cleanup accepted another process identity")
			}
			cancel()
		}
		return true
	})
	if !checked {
		t.Fatal("No owned command was admitted")
	}
}

func TestRealPTYUnderRaceDetector(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	controls := make(chan Control)
	events := make(chan Event, 32)
	done := make(chan error, 1)
	root := t.TempDir()
	go func() {
		done <- terminal(ctx, Request{Terminal: true, Cwd: root, Cols: "83", Rows: "29"}, controls, func(e Event) bool { events <- e; return true })
		close(events)
	}()
	select {
	case event := <-events:
		if event.Type != "started" {
			t.Fatalf("Unexpected initial event: %#v", event)
		}
	case <-ctx.Done():
		t.Fatal("PTY startup timed out")
	}
	controls <- Control{Type: "admit"}
	select {
	case controls <- Control{Type: "input", Data: "printf '\\nNATIVE_RACE:'; test -t 0 && printf 'tty:'; stty size; printf 'Καλημέρα\\n'; exit 7\n"}:
	case <-ctx.Done():
		t.Fatal("PTY admission timed out")
	}
	text := ""
	code := -1
	for e := range events {
		if e.Type == "output" {
			text += e.Data
		}
		if e.Type == "exit" {
			code = e.ExitCode
		}
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(text, "NATIVE_RACE:tty:29 83\r\n") || !strings.Contains(text, "Καλημέρα\r\n") || code != 7 {
		t.Fatalf("Unexpected terminal result: exit=%d, output=%q", code, text)
	}
}

func testCommand(ctx context.Context, q Request, emit func(Event) bool) Result {
	controls := make(chan Control, 1)
	return command(ctx, q, controls, func(e Event) bool {
		ok := emit(e)
		if ok && e.Type == "started" {
			controls <- Control{Type: "admit"}
		}
		return ok
	})
}
func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if Child() != nil {
			os.Exit(127)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}
func TestNoExecutionBeforeAdmission(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "effect")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	controls := make(chan Control)
	result := command(ctx, Request{Command: "touch '" + marker + "'"}, controls, func(e Event) bool {
		if e.Type == "started" {
			time.Sleep(50 * time.Millisecond)
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Error("Command executed before admission")
			}
			return false
		}
		return true
	})
	if result.ExitCode != nil {
		t.Fatal("Unadmitted command returned success")
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("Unadmitted command produced effects")
	}
}
