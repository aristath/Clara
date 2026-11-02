package main

import (
	"bytes"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestFramingAndDamagedRequestIsolation(t *testing.T) {
	request := j.New("id", 1, "request", j.New("op", "estimate", "args", []any{[]any{j.New("role", "user", "content", strings.Repeat("word ", 20000))}, []any{}, "safety"}))
	input := "broken JSON\n" + string(j.Encode(request)) + "\n" + `{"id":2,"request":{"op":"margin","args":[100000]}}`
	var output bytes.Buffer
	if err := run(strings.NewReader(input), &output); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("got %d replies", len(lines))
	}
	for i, line := range lines {
		v, err := j.Decode([]byte(line))
		if err != nil {
			t.Fatal(err)
		}
		envelope := v.(*j.Object)
		reply := envelope.Get("reply").(*j.Object).Get("value").(*j.Object)
		if i == 0 {
			if !reply.Has("error") {
				t.Fatal("damaged request was accepted")
			}
		} else {
			if reply.Has("error") {
				t.Fatalf("healthy request failed: %v", reply.Get("error"))
			}
			if envelope.Get("id") != float64(i) {
				t.Fatalf("wrong response identity: %v", envelope.Get("id"))
			}
		}
	}
}
