package agenda

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiagnosticTailDoesNotInterruptSuccessfulCalculation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "calculator")
	// Enough diagnostics to exceed the retained tail, followed by valid output.
	if err := os.WriteFile(path, []byte("#!/bin/sh\nhead -c 1048600 /dev/zero >&2\nprintf '{}\\n'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	e := NewEngine(path)
	defer e.Close()
	output, err := e.Calculate(context.Background(), []byte(`{}`), "../../data/calendar.json")
	if err != nil || strings.TrimSpace(string(output)) != "{}" {
		t.Fatal(string(output), err)
	}
}
