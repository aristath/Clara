package domains

import (
	"context"

	"errors"

	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestToolDeliveryAttachmentsUseSharedMediaOwner(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	h := New(t.TempDir(), app, "user-1", nil)
	t.Cleanup(h.Close)
	refs := []any{}
	for _, family := range []string{"image", "video", "audio"} {
		_, err := h.media.Publish(filepath.Join(h.root, "users", "clara", "assets"), strings.NewReader("saved bytes"), media.Record{"id": family, "filename": family + ".bin", "mimeType": family + "/test", "width": 12, "height": 34, "source": "tool", "provenance": media.Record{"tool": "generate_" + family}}, 1700000000000)
		if err != nil {
			t.Fatal(err)
		}
		ref := j.New("assetId", family, "filename", family+"-named.bin", "transcript", "Exact speech", "speech", family == "audio")
		if family != "audio" {
			ref.Set("alt", "Exact α😀")
		}
		refs = append(refs, ref)
	}
	job := j.New("callId", "call", "name", "render", "status", "succeeded")
	result := j.New("ok", true, "text", "Accepted output", "attachments", refs)
	parts, err := h.toolDeliveryParts(context.Background(), "user-1", job, result, j.New())
	if err != nil || len(parts) != 4 {
		t.Fatalf("Projection: %s, %v", j.Encode(parts), err)
	}
	for index, family := range []string{"image", "video", "audio"} {
		part := objectValue(parts[index+1])
		if part.Get("type") != family || part.Get("assetId") != family || part.Get("filename") != family+"-named.bin" || part.Get("source") != "tool" {
			t.Fatalf("Lost metadata: %s", j.Encode(part))
		}
		if family == "audio" && part.Get("transcript") != "Exact speech" {
			t.Fatal("Lost embedded speech")
		}
		if family != "audio" && part.Get("alt") != "Exact α😀" {
			t.Fatal("Lost visual attachment description")
		}
	}
	// Existing owned attachments need no re-read; missing unrelated output still defers.
	parts, err = h.toolDeliveryParts(context.Background(), "user-1", job, result, j.New("parts", parts))
	if err != nil || len(parts) != 1 {
		t.Fatalf("Attachment dedupe: %s, %v", j.Encode(parts), err)
	}
	if _, err := h.toolDeliveryParts(context.Background(), "other", job, result, j.New()); err == nil {
		t.Fatal("Shared media leaked to another profile")
	}
	if foreground := h.foregroundToolAttachments(context.Background(), "other", refs); len(values(foreground.Get("parts"))) != 0 || !strings.Contains(stringValue(foreground.Get("notice")), "Do not generate a duplicate") {
		t.Fatal("Foreground projection bypassed profile visibility")
	}
	result.Set("attachments", []any{j.New("assetId", "missing")})
	if parts, err := h.toolDeliveryParts(context.Background(), "user-1", job, result, j.New()); err == nil || parts != nil {
		t.Fatal("Missing attachment became successful partial delivery")
	}
}

func TestForegroundSpeechRemainsUsefulDuringSourceOutage(t *testing.T) {
	root := filepath.Join(t.TempDir(), "unavailable-root")
	callbacks := 0
	h := New(root, root, "user-1", func(context.Context, string, string, any) (any, error) {
		callbacks++
		return nil, errors.New("Retained source observations unavailable")
	})
	t.Cleanup(h.Close)
	recipe := j.New("assetId", "recipe", "speech", j.New("mode", "custom", "language", "en"), "transcript", "Accepted speech")
	call := func(refs []any) *j.Object {
		return h.privateCall(j.New("domain", "result-recovery", "op", "attachments", "user", "user-1", "refs", refs))
	}
	pure := call([]any{recipe})
	if pure.Get("error") != nil || callbacks != 0 || len(values(objectValue(pure.Get("result")).Get("parts"))) != 1 {
		t.Fatal("Replayable speech acquired an unrelated filesystem dependency", string(j.Encode(pure)))
	}
	mixed := call([]any{j.New("assetId", "missing"), recipe})
	result := objectValue(mixed.Get("result"))
	if mixed.Get("error") != nil || callbacks == 0 || len(values(result.Get("parts"))) != 1 || !strings.Contains(stringValue(result.Get("notice")), "Attachment missing was saved") {
		t.Fatal("An unavailable file hid useful accepted speech", string(j.Encode(mixed)))
	}
	if _, err := os.Stat(root); !os.IsNotExist(err) {
		t.Fatal("Attachment projection bootstrapped unavailable storage", err)
	}
}
