package domains

import (
	"context"
	"encoding/base64"
	"errors"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAttachImageRejectsAnObjectPathBeforeReadingFiles(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	reply := h.InvokeTool(t.Context(), "user-1", "attach_image", j.New("path", j.New("local", "/tmp/a.png")), j.New("callId", "invalid-image-path"))
	problem := stringValue(reply.Get("error"))
	if !strings.Contains(problem, "path") || !strings.Contains(problem, "string") || reply.Get("result") != nil {
		t.Fatal("invalid path reached image storage", string(j.Encode(reply)))
	}
}

func TestViewImageUsesOriginalBytesWithoutCreatingAnAsset(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	data := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWYQAAAAASUVORK5CYII="
	bytes, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "original.png")
	if err := os.WriteFile(path, bytes, 0600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		reply := invokeUntilCompleted(t, h, context.Background(), "user-1", "view_image", j.New("path", path), j.New())
		result := objectValue(reply.Get("result"))
		if reply.Get("error") != nil || len(values(result.Get("observations"))) != 1 || result.Get("attachments") != nil ||
			!strings.Contains(string(j.Encode(result.Get("observations"))), "data:image/png;base64,"+data) {
			t.Fatal(reply)
		}
		entries, err := os.ReadDir(filepath.Join(root, "users/user-1/assets"))
		if err != nil && !os.IsNotExist(err) || len(entries) != 0 {
			t.Fatal("view_image copied image or metadata", entries, err)
		}
	}
	if original, err := os.ReadFile(path); err != nil || string(original) != string(bytes) {
		t.Fatal("original changed", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	reply := invokeUntilCompleted(t, h, context.Background(), "user-1", "view_image", j.New("path", path), j.New())
	if reply.Get("error") == nil {
		t.Fatal("missing original was replaced by an implicit cached copy", reply)
	}
}

func TestViewingAnExistingAssetDoesNotPublishAnotherAsset(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	data, err := os.ReadFile("../../media/testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader(string(data)), media.Record{"id": "existing", "filename": "original.png", "mimeType": "image/png", "buffer": true}, 1000); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	reply := invokeUntilCompleted(t, h, context.Background(), "user-1", "view_image", j.New("asset_id", "existing"), j.New())
	result := objectValue(reply.Get("result"))
	if reply.Get("error") != nil || len(values(result.Get("observations"))) != 1 || result.Get("attachments") != nil {
		t.Fatal(reply)
	}
	path, err := h.mediaRun(t.Context(), "user-1", "asset-path", media.Record{"id": "existing"})
	if err != nil {
		t.Fatal(err)
	}
	attached := invokeUntilCompleted(t, h, t.Context(), "user-1", "attach_image", j.New("path", j.String(path), "alt", "Picture"), j.New("callId", "attach-existing"))
	if attached.Has("error") || !j.DeepEqual(objectValue(attached.Get("result")).Get("attachments"), []any{j.New("assetId", "existing", "alt", "Picture")}) {
		t.Fatal("attaching an existing image copied or lost its identity", string(j.Encode(attached)))
	}
	after, err := os.ReadDir(directory)
	if err != nil || len(before) != len(after) {
		t.Fatal("viewing saved asset created files", err)
	}
	for i := range before {
		if before[i].Name() != after[i].Name() {
			t.Fatal("saved asset files changed")
		}
	}
}
func TestInspectionPixelsReachModelWithoutSavedChatAttachments(t *testing.T) {
	h, _ := recallFixture(t)
	h.appRoot = contextApp(t)
	observe := nativeTestObservations()
	h.effect = func(_ context.Context, action, _ string, args any) (any, error) {
		if action == "domainObservations" {
			return observe(args), nil
		}
		if action == "contextProvider" {
			return j.New("handles", []any{}, "states", []any{}), nil
		}
		return nil, errors.New("inspection must not repeat an accepted tool")
	}
	data, err := os.ReadFile("../../media/testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	observation, err := imageReadObservation(data, "Original image")
	if err != nil {
		t.Fatal(err)
	}
	jobs, calls := []any{}, []any{}
	for _, id := range []string{"a", "b"} {
		args := j.New("path", "original-"+id+".png")
		value, err := h.jobCall("user-1", "create", j.New("name", "view_image", "args", args, "callId", "original-"+id, "owner", j.New("userId", "user-1", "sessionId", "chat", "runId", "original", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
		if err != nil {
			t.Fatal(err)
		}
		job := objectValue(value)
		jobs = append(jobs, job.Get("id"))
		if _, err := h.jobCall("user-1", "finish", job.Get("id"), "succeeded", j.New("ok", true, "text", "Image inspected.", "observations", []any{observation})); err != nil {
			t.Fatal(err)
		}
		calls = append(calls, j.New("id", "recover-"+id, "function", j.New("name", "view_image", "arguments", string(j.Encode(args)))))
	}
	settings := j.New("mcpServers", []any{})
	e := &chatExposure{h: h, ctx: context.Background(), user: "user-1", lease: "inspection", settings: settings, scope: j.New("profile", "chat", "settings", settings, "sessionId", "chat"), toolContext: j.New("sessionId", "chat", "agentRunner", true)}
	parts := []any{}
	messages, err := e.executeCalls(j.New("id", "continuation", "sessionId", "chat", "assistantMessageId", float64(3)), calls, float64(1), h.root, jobs, 12000, j.New(),
		func(items []any) (bool, error) { parts = append(parts, items...); return true, nil }, func(string, *j.Object) error { return nil })
	if err != nil || len(messages) != 4 || len(parts) != 4 {
		t.Fatal("model observations lost", err, string(j.Encode(messages)), string(j.Encode(parts)))
	}
	if objectValue(messages[0]).Get("role") != "tool" || objectValue(messages[1]).Get("role") != "tool" {
		t.Fatal("observations interrupted parallel tool result order")
	}
	wire := string(j.Encode(messages[2:]))
	if !strings.Contains(wire, "data:image/png;base64,"+base64.StdEncoding.EncodeToString(data)) {
		t.Fatal("pixels did not reach model")
	}
	archived := string(j.Encode(parts))
	if strings.Contains(archived, "image_url") || strings.Contains(archived, base64.StdEncoding.EncodeToString(data)) {
		t.Fatal("image was copied into saved chat attachments", archived)
	}
	for _, part := range parts {
		if objectValue(part).Get("type") != "tool_call" && objectValue(part).Get("type") != "tool_result" {
			t.Fatal("saved image attachment", part)
		}
	}
	entries, err := os.ReadDir(filepath.Join(h.root, "users/user-1/assets"))
	if err != nil && !os.IsNotExist(err) || len(entries) > 0 {
		t.Fatal("image files published", entries, err)
	}
}

func TestImageInspectionAndAttachmentReuseKeepMetadataAndProfileOwnership(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	data, err := os.ReadFile("../../media/testdata/processing/source.png")
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(h.root, "users/user-1/assets")
	row, err := h.media.Publish(directory, strings.NewReader(string(data)), media.Record{"id": "original", "filename": "original.png", "mimeType": "image/png", "source": "upload", "provenance": media.Record{"tool": "upload", "parameters": media.Record{"original": true}}}, 1000)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.media.Run(media.Record{"op": "update", "directory": directory, "id": "original", "patch": media.Record{"description": "Original description", "tags": []any{"identity-seed"}}}); err != nil {
		t.Fatal(err)
	}
	metadata, err := os.ReadFile(filepath.Join(directory, "original.meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(directory, stringValue(row["storageKey"]))
	alias, external := filepath.Join(t.TempDir(), "alias.png"), filepath.Join(t.TempDir(), "external.png")
	if err := os.Symlink(path, alias); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(external, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{path, alias, external} {
		result := mediaToolResult(t, h, "user-1", "view_image", j.New("path", source))
		if result.Get("ok") != true || result.Has("attachments") || !strings.Contains(string(j.Encode(result.Get("observations"))), "data:image/png;base64,"+base64.StdEncoding.EncodeToString(data)) {
			t.Fatal("inspection copied or changed image", string(j.Encode(result)))
		}
	}
	metadata = []byte(strings.Replace(string(metadata), "Original description", "External description", 1))
	if err := os.WriteFile(filepath.Join(directory, "original.meta.json"), metadata, 0600); err != nil {
		t.Fatal(err)
	}
	dataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(data)
	for _, args := range []*j.Object{j.New("path", external), j.New("data_url", dataURL)} {
		result := mediaToolResult(t, h, "user-1", "attach_image", args.Merge(j.New("filename", "message-label.png", "alt", "A different caption")))
		if !j.DeepEqual(result.Get("attachments"), []any{j.New("assetId", "original", "filename", "message-label.png", "alt", "A different caption")}) {
			t.Fatal("attachment changed saved identity or label", string(j.Encode(result)))
		}
	}
	after, err := os.ReadFile(filepath.Join(directory, "original.meta.json"))
	if err != nil || string(after) != string(metadata) {
		t.Fatal("inspection/reuse changed original metadata", err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 2 {
		t.Fatal("inspection/reuse created duplicate files", entries, err)
	}
	second, err := h.media.Publish(directory, strings.NewReader(string(data)), media.Record{"id": "second", "filename": "second-event.png", "mimeType": "image/png", "source": "tool"}, 2000)
	if err != nil {
		t.Fatal(err)
	}
	selected := mediaToolResult(t, h, "user-1", "attach_image", j.New("path", filepath.Join(directory, stringValue(second["storageKey"]))))
	if objectValue(values(selected.Get("attachments"))[0]).Get("assetId") != "second" {
		t.Fatal("direct path lost identity to older matching hash", string(j.Encode(selected)))
	}
	other := mediaToolResult(t, h, "user-2", "attach_image", j.New("data_url", dataURL, "filename", "user-2.png"))
	attachment := objectValue(values(other.Get("attachments"))[0])
	if other.Get("ok") != true || attachment.Get("assetId") == "original" {
		t.Fatal("hash match crossed profile", string(j.Encode(other)))
	}
	if bytes, err := os.ReadFile(path); err != nil || string(bytes) != string(data) {
		t.Fatal("inspection altered original bytes", err)
	}
}
