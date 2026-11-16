package process

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPreparedTerminalWorkspaceRejectsMissingOrSubstitutedSourcesAndRecoversItsOriginalDirectory(t *testing.T) {
	root := t.TempDir()
	path, alias := filepath.Join(root, "workspace"), filepath.Join(root, "alias")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path, alias); err != nil {
		t.Fatal(err)
	}
	request, err := PrepareTerminal(alias)
	if err != nil {
		t.Fatal("Valid workspace alias rejected", err)
	}
	if err := os.Rename(path, path+"-original"); err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		err := terminal(t.Context(), request, make(chan Control), func(event Event) bool { t.Error("Unavailable workspace admitted a process", event.Type); return false })
		if err == nil {
			t.Fatal("Unavailable workspace fell back to another directory")
		}
	}
	check()
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	check()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+"-original", path); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "other")
	if err := os.Mkdir(other, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, alias); err != nil {
		t.Fatal(err)
	}
	check()
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path, alias); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	controls := make(chan Control, 1)
	started := make(chan struct{})
	done := make(chan error, 1)
	var output strings.Builder
	go func() {
		done <- terminal(ctx, request, controls, func(event Event) bool {
			if event.Type == "started" {
				controls <- Control{Type: "admit"}
				close(started)
			}
			if event.Type == "output" {
				output.WriteString(event.Data)
			}
			return true
		})
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("Original workspace did not recover")
	}
	controls <- Control{Type: "input", Data: "printf '\\nPINNED_WORKSPACE=%s\\n' \"$PWD\"; exit\n"}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("Restored workspace did not finish")
	}
	if !strings.Contains(output.String(), "PINNED_WORKSPACE="+alias+"\r\n") {
		t.Fatal("Shell used another workspace", output.String())
	}
}
