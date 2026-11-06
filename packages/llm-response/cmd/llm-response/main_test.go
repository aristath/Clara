package main

import (
	"bufio"
	"bytes"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFramesSurviveMalformedAndLargeRequests(t *testing.T) {
	request := j.New("id", 1, "request", j.New("op", "visible", "args", []any{strings.Repeat("word ", 20000)}))
	input := "broken JSON\n" + string(j.Encode(request)) + "\n" + `{"id":2,"request":{"op":"visible","args":["<think>private</think>Done"]}}`
	var output bytes.Buffer
	if err := run(strings.NewReader(input), &output); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("got %d frames", len(lines))
	}
	for index, line := range lines {
		v, err := j.Decode([]byte(line))
		if err != nil {
			t.Fatal(err)
		}
		envelope := v.(*j.Object)
		reply := envelope.Get("reply").(*j.Object).Get("value").(*j.Object)
		if index == 0 {
			if !reply.Has("error") {
				t.Fatal("missing damaged-request diagnostic")
			}
		} else if reply.Has("error") || envelope.Get("id") != float64(index) {
			t.Fatalf("healthy request failed: %s", line)
		}
	}
}

func TestMetadataDoesNotBlockCalculationsAndCancelsAdmittedHTTP(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { close(started); <-r.Context().Done(); close(stopped) }))
	defer provider.Close()
	input, send := io.Pipe()
	receive, output := io.Pipe()
	finished := make(chan error, 1)
	go func() { finished <- run(input, output); output.Close() }()
	reader := bufio.NewReader(receive)
	submit := func(id int, q *j.Object) {
		t.Helper()
		if _, err := send.Write(append(j.Encode(j.New("id", id, "request", q)), '\n')); err != nil {
			t.Fatal(err)
		}
	}
	read := func() *j.Object {
		t.Helper()
		line, err := reader.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		value, err := j.Decode(line)
		if err != nil {
			t.Fatal(err)
		}
		return value.(*j.Object)
	}
	submit(1, j.New("op", "metadata-context", "requestId", "lookup", "args", []any{j.New("client", j.New("baseURL", provider.URL+"/v1"), "model", "fixture", "timeoutMs", 600000)}))
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("Metadata did not start")
	}
	submit(2, j.New("op", "visible", "args", []any{"Calculation continues"}))
	if reply := read(); reply.Get("id") != float64(2) {
		t.Fatal("Metadata blocked pure calculation", string(j.Encode(reply)))
	}
	submit(3, j.New("op", "metadata-cancel", "requestId", "lookup"))
	for i := 0; i < 2; i++ {
		read()
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("Cancellation did not reach provider")
	}
	send.Close()
	select {
	case err := <-finished:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("Owner did not close")
	}
}
