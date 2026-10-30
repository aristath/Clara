package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestPersistentProtocol(t *testing.T) {
	root := t.TempDir()
	config, err := filepath.Abs("../../../../data/calendar.json")
	if err != nil {
		t.Fatal(err)
	}
	requests := []map[string]any{{"op": "create", "input": map[string]any{"title": "Task"}}, {"op": "get", "id": 1}, {"op": "update", "id": 1, "patch": map[string]any{"done": true}}, {"op": "get", "id": 1}, {"op": "delete", "id": 1}, {"op": "get", "id": 1}}
	var input bytes.Buffer
	for index, q := range requests {
		q["directory"] = root
		q["calendarConfig"] = config
		q["now"] = 1000
		b, _ := json.Marshal(map[string]any{"id": index + 1, "request": q})
		fmt.Fprintln(&input, string(b))
	}
	var output bytes.Buffer
	if err = run(&input, &output); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(output.String()), "\n")
	if len(lines) != 6 {
		t.Fatal(output.String())
	}
	replies := make(map[int]json.RawMessage)
	for _, line := range lines {
		var reply struct {
			ID    int
			Reply json.RawMessage
		}
		if err := json.Unmarshal([]byte(line), &reply); err != nil {
			t.Fatal(err)
		}
		replies[reply.ID] = reply.Reply
	}
	for _, id := range []int{1, 2, 3, 4} {
		var reply struct {
			Value map[string]any
			Error string
		}
		if err := json.Unmarshal(replies[id], &reply); err != nil || reply.Error != "" {
			t.Fatal(string(replies[id]), err)
		}
		if (reply.Value["done"] == true) != (id >= 3) {
			t.Fatal(string(replies[id]))
		}
	}
	if string(replies[5]) != "{\"value\":true}" || string(replies[6]) != "{\"value\":null}" {
		t.Fatal(replies)
	}

}
func TestMalformedRequestDoesNotEndProtocol(t *testing.T) {
	var out bytes.Buffer
	if err := run(strings.NewReader("{\n{}\n"), &out); err != nil {
		t.Fatal(err)
	}
	if len(strings.Split(strings.TrimSpace(out.String()), "\n")) != 2 {
		t.Fatal(out.String())
	}
}
