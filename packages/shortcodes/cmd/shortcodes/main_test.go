package main

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestPipeProcessesIndependentRequestsAndFinalUnterminatedLine(t *testing.T) {
	released := make(chan struct{})
	var output bytes.Buffer
	err := run(strings.NewReader("first\nsecond"), &output, func(input []byte) []byte {
		if strings.TrimSpace(string(input)) == "first" {
			<-released
		} else {
			close(released)
		}
		return bytes.TrimSpace(input)
	})
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 2 || !strings.Contains(output.String(), "first\n") || !strings.Contains(output.String(), "second\n") {
		t.Fatalf("replies: %q", output.String())
	}
}
func TestPipeAcceptsLargeRequestAndReportsOutputFailure(t *testing.T) {
	input := strings.Repeat("x", 2*1024*1024)
	var output bytes.Buffer
	if err := run(strings.NewReader(input), &output, func(data []byte) []byte { return data }); err != nil {
		t.Fatal(err)
	}
	if output.String() != input+"\n" {
		t.Fatal("large request truncated")
	}
	expected := errors.New("output unavailable")
	if err := run(strings.NewReader("request"), failedOutput{expected}, func(data []byte) []byte { return data }); !errors.Is(err, expected) {
		t.Fatalf("write error: %v", err)
	}
}

type failedOutput struct{ err error }

func (f failedOutput) Write([]byte) (int, error) { return 0, f.err }
