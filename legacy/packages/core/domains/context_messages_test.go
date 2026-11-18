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

// Editable fixture data must never share the checkout's runtime configuration.
func editableContextApp(t *testing.T) string {
	t.Helper()
	root, source := t.TempDir(), contextApp(t)
	if err := os.CopyFS(filepath.Join(root, "data"), os.DirFS(filepath.Join(source, "data"))); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"scripts", ".bin"} {
		if err := os.Symlink(filepath.Join(source, name), filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	return root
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
	appRoot, marker, gate := controlledCodec(t)
	if err := os.WriteFile(gate, []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	h, _ := codecOwner(t, root, appRoot)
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
		if err != nil || !strings.HasPrefix(value, "data:image/png;base64,") {
			t.Fatal(value, err)
		}
	}
	if data, err := os.ReadFile(marker); err != nil || string(data) != "x" {
		t.Fatal("codec result not cached", string(data), err)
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

func TestVisualToolAttachmentsAndHistoryKeepTemporalMIMEPlanningAndProfileIsolation(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	directory := filepath.Join(h.root, "users/user-1/assets")
	for _, row := range []struct{ id, mime, wire string }{{"movie", "video/mp4", "video_url"}, {"animation", "image/gif", "video_url"}, {"picture", "image/png", "image_url"}, {"sound", "audio/wav", ""}} {
		if _, err := h.media.Publish(directory, strings.NewReader("media bytes"), media.Record{"id": row.id, "filename": row.id, "mimeType": row.mime, "source": "tool"}, 1); err != nil {
			t.Fatal(err)
		}
		projected, err := h.projectContextMessage(t.Context(), "user-1", j.New("toolMedia", true, "parts", []any{j.New("assetId", row.id)}))
		if err != nil {
			t.Fatal(err)
		}
		messages := values(projected.Get("messages"))
		wire := string(j.Encode(messages))
		if row.wire == "" {
			if len(messages) != 0 {
				t.Fatal("audio entered visual observations", wire)
			}
			continue
		}
		if len(messages) != 1 || !strings.Contains(wire, `"type":"`+row.wire+`"`) || !strings.Contains(wire, "data:"+row.mime+";base64,"+base64.StdEncoding.EncodeToString([]byte("media bytes"))) {
			t.Fatal("visual MIME or pixels changed", wire)
		}
		if row.wire == "video_url" {
			if chatcontext.Estimate(messages, nil, "messages") < 32768 {
				t.Fatal("temporal input lost its budget")
			}
			result := mediaToolResult(t, h, "user-1", "view_video", j.New("asset_id", row.id))
			if result.Get("ok") != true || objectValue(values(result.Get("attachments"))[0]).Get("assetId") != row.id {
				t.Fatal("saved animation lost attachment", string(j.Encode(result)))
			}
		}
	}
	for _, sample := range []struct{ user, id string }{{"user-1", "picture"}, {"user-2", "movie"}} {
		if reply := invokeUntilCompleted(t, h, t.Context(), sample.user, "view_video", j.New("asset_id", sample.id), j.New("callId", uuid())); !reply.Has("error") {
			t.Fatal("still or foreign image accepted as owned animation", string(j.Encode(reply)))
		}
	}
	message := j.New("role", "assistant", "content", j.New("version", 2, "parts", []any{j.New("type", "tool_call", "id", "generate", "name", "generate_video", "args", j.New("prompt", "An animation")), j.New("type", "tool_result", "id", "generate", "name", "generate_video", "result", "Saved"), j.New("type", "video", "assetId", "movie", "filename", "movie.mp4", "mimeType", "video/mp4", "source", "tool")}))
	for _, planning := range []bool{true, false} {
		projected, err := h.projectContextMessage(t.Context(), "user-1", j.New("message", message, "planning", planning, "supportsTools", true))
		wire := string(j.Encode(projected))
		if err != nil || !strings.Contains(wire, `"video_url"`) || !strings.Contains(wire, "generate") {
			t.Fatal("saved video or accepted tool history lost", wire, err)
		}
		if planning && strings.Contains(wire, "data:video") {
			t.Fatal("planning read video bytes", wire)
		}
	}
	path, err := h.mediaRun(t.Context(), "user-1", "asset-path", media.Record{"id": "movie"})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{stringValue(path), filepath.Join(directory, "movie.meta.json")} {
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
	projected, err := h.projectContextMessage(t.Context(), "user-1", j.New("message", message, "supportsTools", true))
	wire := string(j.Encode(projected))
	if err != nil || !strings.Contains(wire, "no longer available") || strings.Contains(wire, `"video_url"`) {
		t.Fatal("deleted video stayed in visual history", wire, err)
	}
}
