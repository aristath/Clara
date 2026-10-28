package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aristath/go-epicure"
)

const configPath = "../../../../data/cooking.json"

func TestStreamCorrelatesRequestsAndKeepsServingAfterAnError(t *testing.T) {
	input := strings.NewReader(`{"id":1,"operation":"neighbors","args":{"ingredient":"rice","limit":2}}
{"id":2,"operation":"neighbors","args":{"ingredient":"pepper"}}
{"id":3,"operation":"ingredient_search","args":{"query":"eggplant","limit":1}}
{"id":4,"operation":"find_pairings","args":{"ingredients":"rice"}}
`)
	var output bytes.Buffer
	if err := run(configPath, input, &output); err != nil {
		t.Fatal(err)
	}
	seen := map[int64]response{}
	scanner := bufio.NewScanner(&output)
	for scanner.Scan() {
		var reply response
		if err := json.Unmarshal(scanner.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		seen[reply.ID] = reply
	}
	if len(seen) != 4 || seen[1].Result["ingredient"] != "rice" || !strings.Contains(seen[2].Error, "Unknown ingredient") || seen[3].Result == nil || !strings.Contains(seen[4].Error, "decode cooking arguments") {
		t.Fatalf("incorrect responses: %+v", seen)
	}
}
func TestRejectsMalformedOrOversizedMessages(t *testing.T) {
	config, err := epicure.LoadConfig(configPath)
	if err != nil {
		t.Fatal(err)
	}
	config.Limits.MaxRequestBytes = 100
	path := filepath.Join(t.TempDir(), "cooking.json")
	data, _ := json.Marshal(config)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{`{"unknown":true}`, `{"operation":"neighbors"} {}`, strings.Repeat("x", 101)} {
		var output bytes.Buffer
		if err := run(path, strings.NewReader(input), &output); err == nil {
			t.Fatalf("invalid message accepted: %s", input)
		}
	}
}
func TestResponseSafeguardFailsOneRequestWithoutEndingTheStream(t *testing.T) {
	config, err := epicure.LoadConfig(configPath)
	if err != nil {
		t.Fatal(err)
	}
	config.Limits.MaxResponseBytes = 100
	path := filepath.Join(t.TempDir(), "cooking.json")
	data, _ := json.Marshal(config)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err := run(path, strings.NewReader("{\"id\":1,\"operation\":\"neighbors\",\"args\":{\"ingredient\":\"rice\"}}\n"), &output); err != nil {
		t.Fatal(err)
	}
	var reply response
	if err = json.Unmarshal(output.Bytes(), &reply); err != nil || !strings.Contains(reply.Error, "safeguard") {
		t.Fatalf("response limit ignored: %s %v", output.Bytes(), err)
	}
}
func TestCancellingOneRequestDoesNotCancelAnother(t *testing.T) {
	reader, writer := io.Pipe()
	var output bytes.Buffer
	done := make(chan error, 1)
	go func() { done <- run(configPath, reader, &output) }()
	request := `{"id":1,"operation":"dish_analysis","args":{"ingredients":["tomato","basil","rice","chicken","beef","pork","ginger","garlic","onion","carrot","cabbage","miso"]}}` + "\n" + `{"cancel":1}` + "\n" + `{"id":2,"operation":"neighbors","args":{"ingredient":"rice","limit":1}}` + "\n"
	if _, err := io.WriteString(writer, request); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	replies := map[int64]response{}
	scanner := bufio.NewScanner(&output)
	for scanner.Scan() {
		var reply response
		_ = json.Unmarshal(scanner.Bytes(), &reply)
		replies[reply.ID] = reply
	}
	if replies[2].Result["ingredient"] != "rice" {
		t.Fatalf("other caller was cancelled: %+v", replies)
	}
	if !strings.Contains(replies[1].Error, "canceled") {
		t.Fatalf("cancellation lost: %+v", replies[1])
	}
}

func TestMessagesLargerThanTheInitialReadBufferAreAccepted(t *testing.T) {
	ingredients := make([]string, 12000)
	for i := range ingredients {
		ingredients[i] = "rice"
	}
	data, err := json.Marshal(map[string]any{"id": 1, "operation": "find_pairings", "args": map[string]any{"ingredients": ingredients}})
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err = run(configPath, bytes.NewReader(append(data, '\n')), &output); err != nil {
		t.Fatal(err)
	}
	var reply response
	if err = json.Unmarshal(output.Bytes(), &reply); err != nil || reply.Error != "" {
		t.Fatalf("large valid request was rejected: %s %v", output.Bytes(), err)
	}
}

func TestConcurrentQuerySafeguardStillAcceptsCancellation(t *testing.T) {
	config, err := epicure.LoadConfig(configPath)
	if err != nil {
		t.Fatal(err)
	}
	config.Limits.MaxConcurrentQueries = 1
	raw, err := os.ReadFile(filepath.Join(config.ModelsDir, "balanced", "vocab.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vocab map[string]int
	if err = json.Unmarshal(raw, &vocab); err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for name := range vocab {
		names = append(names, name)
	}
	path := filepath.Join(t.TempDir(), "cooking.json")
	data, _ := json.Marshal(config)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	first, _ := json.Marshal(map[string]any{"id": 1, "operation": "dish_analysis", "args": map[string]any{"ingredients": names}})
	input := string(first) + "\n" + `{"id":2,"operation":"neighbors","args":{"ingredient":"rice"}}` + "\n" + `{"cancel":1}` + "\n"
	var output bytes.Buffer
	if err = run(path, strings.NewReader(input), &output); err != nil {
		t.Fatal(err)
	}
	replies := map[int64]response{}
	scanner := bufio.NewScanner(&output)
	for scanner.Scan() {
		var reply response
		if err := json.Unmarshal(scanner.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		replies[reply.ID] = reply
	}
	if !strings.Contains(replies[2].Error, "maxConcurrentQueries") || !strings.Contains(replies[1].Error, "canceled") {
		t.Fatalf("admission blocked cancellation: %+v", replies)
	}
}
