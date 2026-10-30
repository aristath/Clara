package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSlowRequestDoesNotBlockOtherReplies(t *testing.T) {
	input, sender := io.Pipe()
	receiver, output := io.Pipe()
	defer sender.Close()
	defer receiver.Close()
	started, release := make(chan struct{}), make(chan struct{})
	releaseOnce := sync.OnceFunc(func() { close(release) })
	defer releaseOnce()
	done := make(chan error, 1)
	go func() {
		done <- run(input, output, func(data []byte) []byte {
			if strings.TrimSpace(string(data)) == "slow" {
				close(started)
				<-release
			}
			return bytes.TrimSpace(data)
		})
		_ = output.Close()
	}()
	if _, err := io.WriteString(sender, "slow\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("request did not start")
	}
	if _, err := io.WriteString(sender, "fast\n"); err != nil {
		t.Fatal(err)
	}
	_ = sender.Close() // EOF must drain the accepted requests.
	replies := make(chan string, 2)
	go func() {
		reader := bufio.NewReader(receiver)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			replies <- strings.TrimSpace(line)
		}
	}()
	select {
	case line := <-replies:
		if line != "fast" {
			t.Fatalf("slow request blocked reply: %q", line)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("fast reply waited for slow request")
	}
	releaseOnce()
	select {
	case line := <-replies:
		if line != "slow" {
			t.Fatalf("missing slow reply: %q", line)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("slow reply was not drained")
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestConcurrentRepliesStayWholeAndDrainAtEOF(t *testing.T) {
	var input, output bytes.Buffer
	const count = 40
	for id := range count {
		if err := json.NewEncoder(&input).Encode(map[string]any{"id": id, "payload": strings.Repeat("Ελληνικά 🌿", 2048)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := run(&input, &output, func(data []byte) []byte { return bytes.TrimSpace(data) }); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(&output)
	seen := map[int]bool{}
	for range count {
		var reply struct {
			ID      int    `json:"id"`
			Payload string `json:"payload"`
		}
		if err := decoder.Decode(&reply); err != nil {
			t.Fatal("interleaved or missing reply:", err)
		}
		if seen[reply.ID] || reply.Payload != strings.Repeat("Ελληνικά 🌿", 2048) {
			t.Fatal("corrupt or duplicate reply:", reply.ID)
		}
		seen[reply.ID] = true
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		t.Fatal("unexpected extra reply:", err)
	}
}

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }
func TestOutputFailureUnblocksInput(t *testing.T) {
	input, sender := io.Pipe()
	defer sender.Close()
	done := make(chan error, 1)
	go func() { done <- run(input, brokenWriter{}, func(data []byte) []byte { return data }) }()
	if _, err := fmt.Fprintln(sender, "request"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, io.ErrClosedPipe) {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("worker kept waiting for input after its output failed")
	}
}
