package domains

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExitedCallerCannotStrandNativeWriteQueues(t *testing.T) {
	for _, domain := range []string{"scratchpad", "identity", "settings"} {
		t.Run(domain, func(t *testing.T) {
			child := exec.Command("sleep", "60")
			if err := child.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = child.Process.Kill(); _ = child.Wait() })
			process := storage.WriterIdentity(child.Process.Pid)
			ctx, cancel := context.WithCancel(WithConsumer(context.Background(), process))
			defer cancel()
			root := t.TempDir()
			h := New(root, root, "user-1", nil)
			defer h.Close()
			input := j.New("domain", domain, "user", "user-1", "callId", "first", "content", "original")
			if domain == "scratchpad" {
				input.Set("op", "write")
				input.Set("path", "notes")
				input.Set("mode", "append")
			} else if domain == "identity" {
				input.Set("op", "mutate")
				input.Set("action", "save")
				input.Set("target", "user")
				input.Set("expected", "0")
			} else {
				input.Set("op", "save-device")
				input.Set("value", j.New("defaultModel", "original"))
			}
			prepared := h.privateRequest(ctx, input)
			if prepared.Get("next") == nil {
				t.Fatal(string(j.Encode(prepared)))
			}
			// A lost preparation reply must still return the plan, not publish
			// before the live caller has a chance to retain it.
			retried := h.privateRequest(ctx, input)
			if string(j.Encode(prepared.Get("next"))) != string(j.Encode(retried.Get("next"))) {
				t.Fatal("retry changed the prepared write")
			}
			cancel() // A disconnected request is not a dead process.
			time.Sleep(300 * time.Millisecond)
			h.pendingMu.Lock()
			retained := len(h.pending)
			h.pendingMu.Unlock()
			if retained != 1 {
				t.Fatal("live caller's reservation was released")
			}
			if err := child.Process.Kill(); err != nil {
				t.Fatal(err)
			}
			_ = child.Wait()
			if !storage.WriterExited(process) {
				t.Fatal("exited process still appears live")
			}
			deadline := time.After(3 * time.Second)
			for {
				h.pendingMu.Lock()
				left := len(h.pending)
				h.pendingMu.Unlock()
				if left == 0 {
					break
				}
				select {
				case <-deadline:
					t.Fatal("exited caller stranded its reservation")
				case <-time.After(10 * time.Millisecond):
				}
			}
			later := input.Copy()
			later.Set("callId", "later")
			later.Set("content", "newer")
			later.Set("expected", "1")
			later.Set("value", j.New("defaultModel", "newer"))
			if reply := finishDomain(h, later); reply.Get("error") != nil {
				t.Fatal(string(j.Encode(reply)))
			}
			if domain == "scratchpad" {
				data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/notes"))
				if err != nil || string(data) != "originalnewer" {
					t.Fatalf("lost or repeated append: %q %v", data, err)
				}
			} else if domain == "identity" {
				reply := h.privateCall(j.New("domain", "identity", "op", "list", "target", "user", "user", "user-1"))
				if rows, ok := reply.Get("result").([]any); !ok || len(rows) != 2 {
					t.Fatalf("lost or repeated revision: %s", j.Encode(reply))
				}
			} else {
				reply := h.setting("user-1", "load-device", nil)
				if reply.Get("error") != nil || reply.Get("result").(*j.Object).Get("defaultModel") != "newer" {
					t.Fatal(string(j.Encode(reply)))
				}
			}
		})
	}
}

func TestCanceledInitialRequestCannotReserveAWrite(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	ctx, cancel := context.WithCancel(WithConsumer(context.Background(), storage.WriterIdentity(os.Getpid())))
	cancel()
	reply := h.privateRequest(ctx, j.New("domain", "scratchpad", "op", "write", "callId", "canceled", "path", "notes", "content", "lost"))
	if reply.Get("error") == nil || len(h.pending) != 0 {
		t.Fatal(string(j.Encode(reply)))
	}
	if _, err := os.Stat(filepath.Join(root, "scratchpad")); !os.IsNotExist(err) {
		t.Fatal("canceled request created storage")
	}
}

func TestUnavailableTransportConsumerDefersWithoutReservingAWrite(t *testing.T) {
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	defer h.Close()
	input := j.New("domain", "scratchpad", "op", "write", "callId", "waiting", "path", "notes", "content", "retained")
	reply := h.privateRequest(WithConsumer(context.Background(), ""), input)
	if reply.Get("next") == nil || reply.Get("retryable") != true || len(h.pending) != 0 {
		t.Fatal(string(j.Encode(reply)))
	}
	if _, err := os.Stat(filepath.Join(root, "scratchpad")); !os.IsNotExist(err) {
		t.Fatal("unknown caller acquired a storage reservation")
	}
}

func TestCallerExitRecoverySurvivesApplicationOwnerReplacement(t *testing.T) {
	child := exec.Command("sleep", "60")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = child.Process.Kill(); _ = child.Wait() })
	process := storage.WriterIdentity(child.Process.Pid)
	root := t.TempDir()
	old := New(root, root, "user-1", nil)
	prepared := old.privateRequest(WithConsumer(context.Background(), process), j.New("domain", "scratchpad", "op", "write", "callId", "first", "path", "notes", "content", "retained", "mode", "append", "user", "user-1"))
	next, ok := prepared.Get("next").(*j.Object)
	if !ok || next.Get("consumer") != process {
		t.Fatalf("caller identity was not retained with the plan: %s", j.Encode(prepared))
	}
	old.Close()
	h := New(root, root, "user-1", func(_ context.Context, _ string, _ string, _ any) (any, error) {
		return j.New("source", prepared.Get("source"), "active", []any{next}), nil
	})
	defer h.Close()
	if err := h.restoreObservations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	deadline := time.After(3 * time.Second)
	for {
		h.pendingMu.Lock()
		left := len(h.pending)
		h.pendingMu.Unlock()
		if left == 0 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("replacement forgot its retained caller's write")
		case <-time.After(10 * time.Millisecond):
		}
	}
	data, err := os.ReadFile(filepath.Join(root, "scratchpad/user-1/notes"))
	if err != nil || string(data) != "retained" {
		t.Fatalf("retained append was lost or repeated: %q %v", data, err)
	}
}
