package storage

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestLockFileWaitsCancelsAndRecoversAfterOwnerDeath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "owner.lock")
	child := exec.Command("python3", "-c", `import fcntl,sys,time
with open(sys.argv[1],'a') as f:
 fcntl.flock(f,fcntl.LOCK_EX)
 print('ready',flush=True)
 time.sleep(30)
`, path)
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = child.Process.Kill(); _ = child.Wait() }()
	ready := make([]byte, 6)
	if _, err = io.ReadFull(stdout, ready); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if f, err := LockFile(ctx, path); !errors.Is(err, context.DeadlineExceeded) {
		if f != nil {
			f.Close()
		}
		t.Fatalf("overlapped live owner: %v", err)
	}
	if err = child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	ctx2, cancel2 := context.WithTimeout(context.Background(), time.Second)
	defer cancel2()
	f, err := LockFile(ctx2, path)
	if err != nil {
		t.Fatal("dead owner blocked recovery", err)
	}
	f.Close()
	f, err = LockFile(ctx2, path)
	if err != nil {
		t.Fatal("descriptor close did not release ownership", err)
	}
	f.Close()
}
