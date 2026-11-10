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
