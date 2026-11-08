package domains

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Explicit opt-in qualification against real local models, with the original
// synthetic messages. Normal checks never contact installed inference services.
func TestLiveCompactionQualification(t *testing.T) {
	appRoot, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	configuration, err := os.ReadFile(filepath.Join(appRoot, ".test-config.json"))
	if errors.Is(err, os.ErrNotExist) {
		t.Skip("compactionLive is not enabled")
	}
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(configuration)
	if err != nil {
		t.Fatal(err)
	}
	options := objectValue(decoded)
	if options.Get("compactionLive") != "1" {
		t.Skip("compactionLive is not enabled")
	}
	data, err := os.ReadFile("testdata/compaction-live-samples.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err = j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	h := settingsApplication(t, nil)
	loaded := h.setting("user-1", "load", nil)
	if loaded.Has("error") {
		t.Fatal(string(j.Encode(loaded)))
	}
	connection := objectValue(loaded.Get("result")).Copy().Merge(objectValue(options.Get("compactionSettings")))
	recipe := settings.ResolveChatCompaction(connection.Get("chatCompaction"))
	results := []any{}
	defer func() {
		path := stringValue(options.Get("compactionReport"))
		if path == "" {
			path = "/tmp/clara-compaction-qualification.json"
		}
		if err := os.WriteFile(path, j.Encode(results), 0600); err != nil {
			t.Error(err)
		}
	}()
	for i, value := range values(decoded) {
		sample := objectValue(value)
		message := objectValue(sample.Get("message"))
		if message == nil {
			message = j.New("id", i+1, "role", "user", "content", sample.Get("text"))
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		record, err := h.compactMessage(ctx, message, connection, recipe, float64(time.Now().UnixMilli()))
		cancel()
		if err != nil {
			t.Fatalf("%s: %v", sample.Get("name"), err)
		}
		if record.Has("retryAt") {
			t.Fatalf("models must actually finish for %s: %s", sample.Get("name"), j.Encode(record))
		}
		var output any = record.Get("segments")
		if sample.Get("name") != "tool-heavy" {
			lines := []string{}
			for _, segment := range values(record.Get("segments")) {
				lines = append(lines, stringValue(objectValue(segment).Get("text")))
			}
			output = strings.Join(lines, "\n")
		}
		result := sample.Copy().Without("message").Merge(j.New("output", output, "methods", record.Get("methods")))
		results = append(results, result)
	}
}
