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

func TestContextMessagesMatchCapturedTSProjections(t *testing.T) {
	data, err := os.ReadFile("../../chat-context/testdata/message-projection-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	defer h.Close()
	cases := values(fixture.Get("cases"))
	if len(cases) != 792 {
		t.Fatal("captured coverage changed", len(cases))
	}
	asset := func(id string) (string, error) {
		if id == "missing" {
			return "", os.ErrNotExist
		}
		return "data:image/png;base64," + id, nil
	}
	for index, entry := range cases {
		sample := objectValue(entry)
		for _, planning := range []bool{true, false} {
			label := "wire"
			if planning {
				label = "planning"
			}
			input := normalizeContextMessage(j.New("message", sample.Get("source"), "options", sample.Get("options"), "segments", sample.Get("segments"), "compacted", sample.Get("compacted"), "supportsTools", sample.Get("tools"), "planning", planning))
			message := objectValue(input.Get("message"))
			parts := values(objectValue(message.Get("content")).Get("parts"))
			resolved := make([]contextMedia, len(parts))
			videos := []string{}
			if !planning && message.Get("role") == "user" {
				for at, part := range parts {
					p := objectValue(part)
					if p.Get("type") == "external_context" {
						videos = append(videos, "https://example.invalid/video")
					}
					if p.Get("type") == "image" || p.Get("type") == "video" {
						id := stringValue(p.Get("assetId"))
						url, err := asset(id)
						resolved[at] = contextMedia{url: url, path: "/assets/" + id, unavailable: err != nil}
					}
				}
			}
			projection, err := h.contextMessageProjection(input, resolved, videos)
			if err != nil {
				t.Fatalf("%d %s: %v", index, label, err)
			}
			if !planning {
				if err := hydrateContextMedia(context.Background(), projection, resolved, videos, asset); err != nil {
					t.Fatal(index, err)
				}
			}
			expected := objectValue(sample.Get(label))
			actual := string(j.Encode(projection.Get("messages")))
			if actual != expected.Get("json") {
				t.Fatalf("%d %s\nactual: %s\nexpected: %s", index, label, actual, expected.Get("json"))
			}
			refs := []any{}
			for range values(projection.Get("messages")) {
				if ref := objectValue(projection.Get("reference")); ref != nil {
					refs = append(refs, ref)
				} else {
					refs = append(refs, nil)
				}
			}
			if !j.DeepEqual(refs, expected.Get("references")) {
				t.Fatalf("%d %s references changed: %s", index, label, j.Encode(refs))
			}
		}
	}
	// The captured provider catalogue exposes these four entries. The final
	// source disappears between metadata selection and hydration, as captured.
	projection := chatcontext.ProjectMessages(j.New("toolMedia", true, "parts", []any{j.New("type", "image", "assetId", "png", "alt", ""), j.New("type", "video", "assetId", "gif"), j.New("type", "video", "assetId", "clipmp4"), j.New("type", "image", "assetId", "missing")}))
	if err := hydrateContextMedia(context.Background(), projection, nil, nil, asset); err != nil {
		t.Fatal(err)
	}
	if !j.DeepEqual(projection.Get("messages"), fixture.Get("toolMedia")) {
		t.Fatal("tool media capture changed", string(j.Encode(projection.Get("messages"))))
	}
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
