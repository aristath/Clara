package storage

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestWriterClaimRecoversExitedUnreapedProcess(t *testing.T) {
	child := exec.Command("true")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer child.Wait()
	deadline := time.Now().Add(5 * time.Second)
	for {
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", child.Process.Pid))
		if err != nil {
			t.Fatal(err)
		}
		fields := strings.Fields(strings.SplitN(string(data), ") ", 2)[1])
		if fields[0] == "Z" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("child did not exit")
		}
		time.Sleep(time.Millisecond)
	}
	if err := syscall.Kill(child.Process.Pid, 0); err != nil {
		t.Fatal("expected an exited process that has not been reaped", err)
	}
	if !WriterExited(WriterIdentity(child.Process.Pid)) {
		t.Fatal("unreaped zombie still appears live")
	}
	path := filepath.Join(t.TempDir(), "writer.json")
	data, err := json.Marshal(map[string]any{"pid": child.Process.Pid, "identity": WriterIdentity(child.Process.Pid)})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if owned, err := ClaimWriter(path, (*os.File).Sync); !owned || err != nil {
		t.Fatal("an exited process prevented storage recovery", owned, err)
	}
	if owned, err := ClaimWriter(path, (*os.File).Sync); owned || err != ErrWriterLive {
		t.Fatal("recovery released the replacement's live claim", owned, err)
	}
}

func TestWriterExitedDistinguishesLiveReusedAndUnknownProcesses(t *testing.T) {
	identity := WriterIdentity(os.Getpid())
	if WriterExited(identity) {
		t.Fatal("current process appears dead")
	}
	if !WriterExited(strconv.Itoa(os.Getpid()) + ":0") {
		t.Fatal("reused PID was treated as the original caller")
	}
	for _, unknown := range []string{"", "not-a-pid:12", "0:12", "-1:12", strconv.Itoa(os.Getpid())} {
		if WriterExited(unknown) {
			t.Fatalf("ambiguous identity %q was considered dead", unknown)
		}
	}
}
