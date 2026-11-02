package main

import (
	"bytes"
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
	"testing"
)

func TestFramesSurviveMalformedAndLargeRequests(t *testing.T) {
	request := j.New("id", 1, "request", j.New("op", "visible", "args", []any{strings.Repeat("word ", 20000)}))
	input := "broken JSON\n" + string(j.Encode(request)) + "\n" + `{"id":2,"request":{"op":"reasoning-delta","args":[{"thinking":"Done"}]}}`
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
