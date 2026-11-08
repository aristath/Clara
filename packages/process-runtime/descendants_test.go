package process

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/aristath/go-storage"
)

func TestCancellationStopsEscapedDescendantsAndPreservesUnrelatedSessions(t *testing.T) {
	unrelated := exec.Command("sleep", "30")
	unrelated.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := unrelated.Start(); err != nil {
		t.Fatal(err)
	}
	unrelatedIdentity := storage.WriterIdentity(unrelated.Process.Pid)
	defer func() { unrelated.Process.Kill(); unrelated.Wait() }()
	path := filepath.Join(t.TempDir(), "child.pid")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan Output, 1)
	go func() {
		out, err := runDirect(ctx, Command{File: "python3", OwnDescendantSessions: true, Args: []string{"-c", `import subprocess,sys,time
subprocess.Popen([sys.executable,"-c",'import os,signal,sys,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);open(sys.argv[1],"w").write(str(os.getpid()));time.sleep(30)',sys.argv[1]],start_new_session=True)
time.sleep(30)`, path}}, nil)
		if err != nil {
			t.Error(err)
		}
		done <- out
	}()
	var child int
	deadline := time.Now().Add(5 * time.Second)
	for child == 0 {
		data, _ := os.ReadFile(path)
		child, _ = strconv.Atoi(strings.TrimSpace(string(data)))
		if child != 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("controlled descendant did not start")
		}
		time.Sleep(5 * time.Millisecond)
	}
	identity := storage.WriterIdentity(child)
	defer func() { _, started, _ := strings.Cut(identity, ":"); _ = Cleanup(child, started) }()
	cancel()
	if out := <-done; !out.Cancelled {
		t.Fatal("command cancellation was lost", out)
	}
	// SIGKILL delivery is asynchronous; observe it within the existing cleanup
	// grace rather than requiring the kernel to schedule both exits together.
	deadline = time.Now().Add(stopGrace)
	for !storage.WriterExited(identity) {
		if time.Now().After(deadline) {
			t.Fatal("escaped TERM-ignoring descendant survived", child)
		}
		time.Sleep(time.Millisecond)
	}
	if storage.WriterExited(unrelatedIdentity) {
		t.Fatal("unrelated session was stopped")
	}
}
