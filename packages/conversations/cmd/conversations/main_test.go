package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestMultipleRequestsAndLargeUnicode(t *testing.T) {
	text := strings.Repeat("🌿\u2028\u2029\n", 20000)
	request, _ := json.Marshal(map[string]any{"op": "search-text", "content": map[string]any{"parts": []any{map[string]any{"type": "text", "text": text}}}, "role": "user"})
	input := `{"op":"unknown"}` + "\n" + string(request)
	var output bytes.Buffer
	if err := run(strings.NewReader(input), &output); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(&output)
	var first, second map[string]any
	if err := decoder.Decode(&first); err != nil {
		t.Fatal(err)
	}
	if first["error"] == nil {
		t.Fatal("missing operation error")
	}
	if err := decoder.Decode(&second); err != nil {
		t.Fatal(err)
	}
	if second["value"] != text {
		t.Fatal("truncated or changed large Unicode response")
	}
}
