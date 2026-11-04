package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestEOFAndMalformedFrames(t *testing.T) {
	input, writer := io.Pipe()
	reader, output := io.Pipe()
	defer reader.Close()
	defer output.Close()
	done := make(chan error, 1)
	go func() { done <- run(context.Background(), input, output) }()
	io.WriteString(writer, "{broken}\n"+`{"id":"next","request":{"op":"power","action":"invalid"}}`+"\n")
	responses := bufio.NewReader(reader)
	lines := []string{}
	for i := 0; i < 2; i++ {
		line, err := responses.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		lines = append(lines, strings.TrimSpace(line))
	}
	writer.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	seen := false
	for _, line := range lines {
		var reply struct {
			ID    any
			Reply struct{ Error string }
		}
		if err := json.Unmarshal([]byte(line), &reply); err != nil {
			t.Fatal(err)
		}
		if reply.Reply.Error == "" {
			t.Fatal("invalid request acknowledged")
		}
		if reply.ID == "next" {
			seen = true
		}
	}
	if !seen {
		t.Fatal("malformed frame prevented subsequent request")
	}
}

type badReader struct{}

func (badReader) Read([]byte) (int, error) { return 0, errors.New("input failed") }
func TestReadError(t *testing.T) {
	if err := run(context.Background(), badReader{}, &bytes.Buffer{}); err == nil || err.Error() != "input failed" {
		t.Fatalf("read error lost: %v", err)
	}
}
