package process

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

func runDirect(ctx context.Context, q Command, started func(int)) (Output, error) {
	controls := make(chan Control, 1)
	return Run(ctx, q, controls, func(event Event) bool {
		if event.Type == "started" {
			if started != nil {
				started(event.PID)
			}
			controls <- Control{Type: "admit"}
		}
		return true
	})
}

// Preserve the eight contracts of the retired playbook shell facade through the
// native process owner it now uses directly. No Node interpreter is required.
func TestPlaybookShellProcessContracts(t *testing.T) {
	for _, c := range []struct {
		name, command, cwd, stdout, stderr string
		env                                map[string]any
		timeout                            any
		code                               int
		timedOut                           bool
	}{
		{name: "stdout", command: "echo hello", stdout: "hello"},
		{name: "stderr", command: "echo oops >&2", stderr: "oops"},
		{name: "nonzero exit", command: "exit 7", code: 7},
		{name: "working directory", command: "pwd", cwd: "/tmp", stdout: "/tmp"},
		{name: "omitted timeout", command: "sleep 0.05; printf done", stdout: "done"},
		{name: "zero timeout", command: "sleep 0.05; printf done", timeout: 0, stdout: "done"},
		{name: "environment", command: `printf '%s' "$CLARA_USER_ID"`, env: map[string]any{"CLARA_USER_ID": "user-2"}, stdout: "user-2"},
		{name: "one second timeout", command: "sleep 5", timeout: float64(1000), timedOut: true, stderr: "Command timed out"},
	} {
		t.Run(c.name, func(t *testing.T) {
			result := testCommand(t.Context(), Request{Command: c.command, Cwd: c.cwd, Env: c.env, TimeoutMs: c.timeout}, func(Event) bool { return true })
			if strings.TrimSpace(result.Stdout) != c.stdout || strings.TrimSpace(result.Stderr) != c.stderr || result.TimedOut != c.timedOut || result.Cancelled {
				t.Fatalf("shell result changed: %#v", result)
			}
			if c.timedOut {
				if result.ExitCode != nil {
					t.Fatal("timed-out process reported an ordinary exit", result)
				}
			} else if result.ExitCode == nil || *result.ExitCode != c.code {
				t.Fatal("shell exit code changed", result)
			}
		})
	}
}

func TestDirectCommandCanReplaceEnvironmentWithoutChangingItsParent(t *testing.T) {
	t.Setenv("CLARA_PROCESS_TEST_INHERITED", "parent")
	for _, replace := range []bool{false, true} {
		out, err := runDirect(context.Background(), Command{File: "/bin/sh", Args: []string{"-c", `printf '%s:%s' "${CLARA_PROCESS_TEST_INHERITED-missing}" "$CHILD_VALUE"`}, Env: map[string]any{"CHILD_VALUE": "child"}, ReplaceEnv: replace}, nil)
		want := "parent:child"
		if replace {
			want = "missing:child"
		}
		if err != nil || out.ExitCode == nil || *out.ExitCode != 0 || string(out.Stdout) != want {
			t.Fatal(replace, out, err)
		}
		if os.Getenv("CLARA_PROCESS_TEST_INHERITED") != "parent" {
			t.Fatal("child modified parent environment")
		}
	}
}

func TestExactEnvironmentSearchesChildPATHAndWorkingDirectory(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "custom-bin")
	if err := os.Mkdir(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "clara-test-executable"), []byte("#!/bin/sh\nprintf child-path"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{bin, "custom-bin"} {
		out, err := runDirect(context.Background(), Command{File: "clara-test-executable", Cwd: root, Env: map[string]any{"PATH": path}, ReplaceEnv: true}, nil)
		if err != nil || out.ExitCode == nil || *out.ExitCode != 0 || string(out.Stdout) != "child-path" {
			t.Fatal(path, out, err)
		}
	}
	_, err := runDirect(context.Background(), Command{File: "sh", Cwd: root, Env: map[string]any{"PATH": bin}, ReplaceEnv: true}, nil)
	if !errors.Is(err, syscall.ENOENT) {
		t.Fatal("used parent PATH despite exact child PATH", err)
	}
}
func TestDirectArgvPreservesLiteralArgumentsAndBinaryFileOutput(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "must-not-exist")
	literal := "a; $(touch '" + marker + "') Καλημέρα\n"
	var written bytes.Buffer
	out, err := runDirect(context.Background(), Command{File: "python3", Args: []string{"-c", "import sys;sys.stdout.buffer.write(bytes([0,255,128])+sys.argv[1].encode())", literal}, Stdout: &written}, nil)
	expected := append([]byte{0, 255, 128}, []byte(literal)...)
	if err != nil || out.ExitCode == nil || *out.ExitCode != 0 || len(out.Stdout) != 0 || !bytes.Equal(written.Bytes(), expected) {
		t.Fatalf("Binary output changed: %#v %v %x", out, err, written.Bytes())
	}
	if _, err = os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("Argument was evaluated by a shell", err)
	}
}

type failedOutput struct{}

func (failedOutput) Write([]byte) (int, error) { return 0, syscall.ENOSPC }
func TestFileOutputFailureStopsAndReapsTheCommand(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pid := 0
	out, err := runDirect(ctx, Command{File: "python3", Args: []string{"-c", "import os,time;os.write(1,b'x'*65536);time.sleep(30)"}, Stdout: failedOutput{}}, func(id int) { pid = id })
	if !errors.Is(err, syscall.ENOSPC) || out.ExitCode != nil {
		t.Fatal(out, err)
	}
	if pid == 0 || syscall.Kill(pid, 0) != syscall.ESRCH {
		t.Fatal("Owned command remained", pid)
	}
}
func TestStreamedOutputRetainsTheConfiguredCaptureSafeguard(t *testing.T) {
	var written bytes.Buffer
	out, err := runDirect(context.Background(), Command{File: "python3", Args: []string{"-c", "import os;os.write(1,b'x'*65536)"}, Stdout: &written, MaxBuffer: 1024}, nil)
	if err != nil || written.Len() != 1024 || out.ExitCode != nil || !out.BufferExceeded || !strings.Contains(string(out.Stderr), "exceeded") {
		t.Fatal(written.Len(), out, err)
	}
}

func TestVectorRequestRetainsBinaryArgumentsAndExactEnvironment(t *testing.T) {
	t.Setenv("CLARA_PROCESS_TEST_INHERITED", "parent")
	literal := "literal; $(not-a-command) Καλημέρα\n"
	q := Request{File: "/bin/sh", Args: []string{"-c", `printf '\377\000%s' "$1"; printf '%s:%s' "${CLARA_PROCESS_TEST_INHERITED-missing}" "$VALUE" >&2`, "fixture", literal}, Env: map[string]any{"VALUE": "child"}, ReplaceEnv: true, Binary: true}
	r := testCommand(context.Background(), q, func(Event) bool { return true })
	if r.ExitCode == nil || *r.ExitCode != 0 || !bytes.Equal(r.StdoutBytes, append([]byte{255, 0}, []byte(literal)...)) || string(r.StderrBytes) != "missing:child" || r.Stdout != "" || r.Stderr != "" {
		t.Fatal(r)
	}
	data, err := json.Marshal(r)
	var decoded Result
	if err != nil || json.Unmarshal(data, &decoded) != nil || !reflect.DeepEqual(r, decoded) {
		t.Fatal("binary result changed through JSON", string(data), err)
	}
}

func TestVectorRequestRetainsConfiguredBufferFact(t *testing.T) {
	r := testCommand(context.Background(), Request{File: "/bin/sh", Args: []string{"-c", "printf '%0256d' 0"}, MaxBuffer: "64", Binary: true}, func(Event) bool { return true })
	if !r.BufferExceeded || len(r.StdoutBytes) != 64 || r.ExitCode != nil {
		t.Fatal(r)
	}
}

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
	if len(r.Stdout) != DefaultMaxBuffer || r.ExitCode != nil || r.Stderr != "Command output exceeded 8 MiB" {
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
	return RunRequest(ctx, q, controls, func(e Event) bool {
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
	result := RunRequest(ctx, Request{Command: "touch '" + marker + "'"}, controls, func(e Event) bool {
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
