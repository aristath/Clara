package main

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

type failingReader struct{ err error }

func (r failingReader) Read([]byte) (int, error) { return 0, r.err }

func TestInputTerminationStopsTheAutomationRuntime(t *testing.T) {
	for _, failure := range []error{io.EOF, io.ErrUnexpectedEOF} {
		for _, op := range []string{"executionRuntime", "executionReturn"} {
			t.Run(failure.Error()+"/"+op, func(t *testing.T) {
				root := t.TempDir() + "/unavailable"
				data, err := json.Marshal(map[string]any{"id": 1, "request": map[string]any{"domain": "automations", "op": op, "callbackScope": "test", "directory": root, "id": root + "\x00" + "11111111-1111-4111-8111-111111111111:answer", "value": "Retained answer"}})
				if err != nil {
					t.Fatal(err)
				}
				done := make(chan error, 1)
				go func() {
					done <- run(io.MultiReader(strings.NewReader(string(data)+"\n"), failingReader{failure}), io.Discard)
				}()
				select {
				case err := <-done:
					if failure == io.EOF && err != nil {
						t.Fatal(err)
					}
					if failure != io.EOF && !errors.Is(err, failure) {
						t.Fatalf("Read error was lost: %v", err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("Input failure left native work waiting for Core")
				}
			})
		}
	}
}
