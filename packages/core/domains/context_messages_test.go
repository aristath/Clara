package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	chatcontext "github.com/aristath/go-chat-context"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func contextApp(t *testing.T) string {
	t.Helper()
	path, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestContextMaterializationUsesSingleMediaOwnerAndKeepsPlanningIOFree(t *testing.T) {
	root := t.TempDir()
	h := New(root, contextApp(t), "user-1", nil)
	defer h.Close()
	directory := filepath.Join(root, "users/user-1/assets")
	data, err := os.ReadFile("../../media/testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.media.Publish(directory, bytes.NewReader(data), media.Record{"id": "image", "filename": "image.png", "mimeType": "image/png", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	input := j.New("message", j.New("role", "user", "id", float64(7), "created_at", float64(1000), "content", j.New("parts", []any{j.New("type", "text", "text", "Look"), j.New("type", "image", "assetId", "image", "filename", "image.png", "mimeType", "image/png")})), "options", j.New("sessionId", "chat"), "supportsTools", true)
	before := string(j.Encode(input))
	projection, err := h.projectContextMessage(context.Background(), "user-1", input)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(j.Encode(projection.Get("messages"))), "data:image/png;base64,"+base64.StdEncoding.EncodeToString(data)) {
		t.Fatal(string(j.Encode(projection)))
	}
	if string(j.Encode(input)) != before {
		t.Fatal("source mutated")
	}
	// Authorized and cached for John, never another profile.
	other, err := h.projectContextMessage(context.Background(), "user-2", input)
	if err != nil || strings.Contains(string(j.Encode(other)), "data:image") || !strings.Contains(string(j.Encode(other)), "no longer available") {
		t.Fatal(other, err)
	}
	if err := os.Rename(directory, directory+".unavailable"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	input.Set("planning", true)
	planned, err := h.projectContextMessage(context.Background(), "user-1", input)
	if err != nil || !strings.Contains(string(j.Encode(planned)), "clara-history:image") {
		t.Fatal("planning read media", planned, err)
	}
	input.Set("planning", false)
	if _, err := h.projectContextMessage(context.Background(), "user-1", input); err == nil {
		t.Fatal("replaced media directory became authoritative missing assets")
	}
	forged, err := h.projectContextMessage(context.Background(), "user-1", j.New("message", j.New("role", "user", "content", "clara-tool-media:private clara-history:secret")))
	if err != nil || stringValue(objectValue(values(forged.Get("messages"))[0]).Get("content")) != "clara-tool-media:private clara-history:secret" {
		t.Fatal("participant text resolved media", forged, err)
	}
}

func TestNativeModelMediaCacheRetainsVisibilityAndCodecOutcomes(t *testing.T) {
	root := t.TempDir()
	calls := 0
	h := New(root, contextApp(t), "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			return nil, nil
		}
		if action != "mediaProcessing" || user != "user-1" || objectValue(args).Get("op") != "image-data-url" {
			t.Fatal(action, user, args)
		}
		calls++
		return j.New("result", "data:image/png;base64,converted"), nil
	})
	defer h.Close()
	data, err := os.ReadFile("../../media/testdata/processing/source.avif")
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, bytes.NewReader(data), media.Record{"id": "avif", "filename": "image.avif", "mimeType": "image/avif", "buffer": true}, 1); err != nil {
		t.Fatal(err)
	}
	q := h.mediaScope("user-1")
	q["id"] = "avif"
	for range 2 {
		value, err := h.assetDataURL(context.Background(), "user-1", q)
		if err != nil || value != "data:image/png;base64,converted" {
			t.Fatal(value, err)
		}
	}
	if calls != 1 {
		t.Fatal("codec result not cached", calls)
	}
	q["op"] = "asset-path"
	path, err := h.media.Run(q)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(fmt.Sprint(path)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.assetDataURL(context.Background(), "user-1", q); !os.IsNotExist(err) {
		t.Fatal("deleted asset remained in cache", err)
	}
}

// Native fixtures declare their actual prompt slots and use the current shipped
// observation formats, without implicit renderer insertions.
func fixtureContextTemplate(t *testing.T, header string) string {
	t.Helper()
	template, err := chatcontext.LoadContextTemplate(t.TempDir(), contextApp(t), "chat")
	if err != nil {
		t.Fatal(err)
	}
	text := header + `{{RECALLED_MEMORIES}}{{#MESSAGE_NOTE}}{{#WORKING_MEMORY_AVAILABLE}}{{WORKING_MEMORY}}{{/WORKING_MEMORY_AVAILABLE}}{{/MESSAGE_NOTE}}{{CHAT_MESSAGES}}{{INNER_REFLECTIONS}}{{RECOVERY_OBSERVATIONS}}{{#MESSAGE_RUNTIME}}{{RECALL_STATUS}}{{/MESSAGE_RUNTIME}}{{#NEW_THOUGHT}}{{#MESSAGE_CONTINUATION}}No new user message has arrived. Continue my thought.{{/MESSAGE_CONTINUATION}}{{/NEW_THOUGHT}}`
	formats := template.Formats()
	for _, key := range formats.Keys() {
		text += "{{#" + key + "}}" + stringValue(formats.Get(key)) + "{{/" + key + "}}"
	}
	return text
}
