package process

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestBlockedTerminalInputCannotGrowWithoutBound(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	controls := make(chan Control, 1)
	invalid := make(chan struct{})
	started := make(chan struct{})
	var rejected sync.Once
	done := make(chan error, 1)
	root := t.TempDir()
	go func() {
		done <- terminal(ctx, Request{Terminal: true, Cwd: root}, controls, func(event Event) bool {
			if event.Type == "started" {
				controls <- Control{Type: "admit"}
				close(started)
			}
			if event.Type == "invalid" {
				rejected.Do(func() { close(invalid) })
			}
			return true
		})
	}()
	marker := filepath.Join(root, "ready")
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("Terminal did not reach admission")
	}
	controls <- Control{Type: "input", Data: fmt.Sprintf("/bin/stty -echo; : > '%s'; /bin/sleep 60\n", marker)}
	for {
		if _, err := os.Stat(marker); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("Shell did not prepare its blocked input")
		case <-time.After(time.Millisecond):
		}
	}
	chunk := strings.Repeat("x", 64*1024)
	for i := 0; i < DefaultMaxBuffer/len(chunk)+8; i++ {
		select {
		case controls <- Control{Type: "input", Data: chunk}:
		case <-invalid:
			goto rejectedInput
		case <-ctx.Done():
			t.Fatal("Unbounded terminal input was not rejected")
		}
	}
	select {
	case <-invalid:
	case <-ctx.Done():
		t.Fatal("Unbounded terminal input was not rejected")
	}
rejectedInput:
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("Rejected input left its terminal running")
	}
}
