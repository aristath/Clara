package main

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestSlowRecordDoesNotBlockIndependentRequests(t *testing.T) {
	entered, release, fast := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- run(strings.NewReader("slow\nfast\n"), &out, func(data []byte) []byte {
			if string(data) == "slow\n" {
				close(entered)
				<-release
			} else {
				close(fast)
			}
			return bytes.TrimSpace(data)
		})
	}()
	<-entered
	select {
	case <-fast:
	case <-time.After(time.Second):
		close(release)
		<-done
		t.Fatal("one slow record blocked an unrelated query")
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "slow\n") || !strings.Contains(out.String(), "fast\n") {
		t.Fatal("lost response")
	}
}
