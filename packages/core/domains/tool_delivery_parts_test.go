package domains

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func deliveryPredecessor(t *testing.T) *j.Object {
	t.Helper()
	data, err := os.ReadFile("testdata/tool-delivery-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprintf("%x", sha256.Sum256(j.Encode(decoded))) != "424f531bccb3de8df35422c4426bc0dc0236d01588aeff473bef526e8482024b" {
		t.Fatal("Actual predecessor capture changed")
	}
	fixture := objectValue(decoded)
	if fixture.Get("predecessor") != "d81f4ea985580f22b1db25b169089b6873bca30f" || fixture.Get("sourceSHA256") != "e8ed83f19c2a2e96a88df0d32028662b740ecd4ffbf3dc5b42118d0b513fdbf9" {
		t.Fatal("Wrong delivery predecessor")
	}
	return fixture
}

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

func TestForegroundAttachmentsMatchActualTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/tool-foreground-attachments-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(decoded)
	if fmt.Sprintf("%x", sha256.Sum256(j.Encode(fixture))) != "1a21df34c059678715110e3e80fc25c51cc977647cd9f45b3a199c7298ba9896" || fixture.Get("sourceSHA256") != "051e5714956474f6fa5cb2c49dcfede610c5bf108806c91f643334aa42902d8a" || fixture.Get("predecessor") != "d81f4ea985580f22b1db25b169089b6873bca30f" {
		t.Fatal("Actual foreground predecessor capture changed")
	}
	cases := values(fixture.Get("cases"))
	if len(cases) != 10 {
		t.Fatal("Missing foreground attachment scenarios")
	}
	app, _ := filepath.Abs("../../..")
	for _, value := range cases {
		capture := objectValue(value)
		input := objectValue(capture.Get("input"))
		t.Run(stringValue(input.Get("name")), func(t *testing.T) {
			h := New(t.TempDir(), app, "user-1", nil)
			t.Cleanup(h.Close)
			directory := filepath.Join(h.root, "users", "user-1", "assets")
			for _, value := range values(input.Get("assets")) {
				asset := objectValue(value)
				options := media.Record{}
				for _, key := range []string{"id", "filename", "mimeType", "width", "height", "source"} {
					options[key] = asset.Get(key)
				}
				if _, err := h.media.Publish(directory, strings.NewReader(stringValue(asset.Get("bytes"))), options, 1700000000000); err != nil {
					t.Fatal(err)
				}
			}
			if input.Get("storageError") == true {
				if err := os.Rename(directory, directory+".held"); err != nil {
					t.Fatal(err)
				}
				defer func() {
					if err := os.Rename(directory+".held", directory); err != nil {
						t.Error(err)
					}
				}()
			}
			reply := h.privateCall(j.New("domain", "result-recovery", "op", "attachments", "user", "user-1", "refs", input.Get("refs")))
			if reply.Get("error") != nil {
				t.Fatal(string(j.Encode(reply)))
			}
			got := objectValue(reply.Get("result"))
			if !j.DeepEqual(got, capture.Get("expected")) {
				t.Fatalf("Native %s; actual predecessor %s", j.Encode(got), j.Encode(capture.Get("expected")))
			}
		})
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
