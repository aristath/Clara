package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestBridgeEOFReapsPendingServiceRequest(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		_, _ = io.Copy(io.Discard, q.Body)
		close(started)
		<-q.Context().Done()
		close(stopped)
	}))
	defer backend.Close()
	input, send := io.Pipe()
	output, receive := io.Pipe()
	defer output.Close()
	result := make(chan error, 1)
	go func() { result <- run(context.Background(), input, receive); _ = receive.Close() }()
	request := map[string]any{"id": 1, "request": map[string]any{"op": "prepare-speech", "requestId": "pending", "config": map[string]any{"speechURL": backend.URL}, "input": map[string]any{"input": "hello"}}}
	if err := json.NewEncoder(send).Encode(request); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("service request did not start")
	}
	_ = send.Close()
	line, err := bufio.NewReader(output).ReadBytes('\n')
	if err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Reply struct {
			Value struct {
				Error string `json:"error"`
			} `json:"value"`
		} `json:"reply"`
	}
	if err = json.Unmarshal(line, &reply); err != nil || reply.Reply.Value.Error == "" {
		t.Fatal("interrupted request was reported successful", string(line), err)
	}
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("bridge EOF left inference running")
	}
	select {
	case err = <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("bridge failed to stop")
	}
}
