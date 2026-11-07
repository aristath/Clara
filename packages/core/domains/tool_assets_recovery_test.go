package domains

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMediaMetadataLostReplyPreservesLaterEdits(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader("saved"), media.Record{"id": "saved", "filename": "original.txt", "mimeType": "text/plain"}, 1000); err != nil {
		t.Fatal(err)
	}
	q := j.New("op", "media_update", "args", j.New("id", "saved", "description", "Accepted description"), "callId", "metadata-lost-reply", "toolInvocation", j.New("user", "user-1", "name", "media_update"))
	prepared := h.beginAssetTool(context.Background(), q)
	frame := objectValue(prepared.Get("next"))
	accepted := h.InvokeTool(context.Background(), "user-1", "media_update", nil, j.New("next", frame))
	if objectValue(accepted.Get("next")).Get("stage") != "asset-result" {
		t.Fatal(string(j.Encode(accepted)))
	}
	if _, err := h.media.Run(media.Record{"op": "update", "directory": directory, "id": "saved", "patch": media.Record{"filename": "newer.txt"}}); err != nil {
		t.Fatal(err)
	}
	// Lose the accepted reply and resume the old prepared intent against its owner.
	// The already-applied patch confirms publication without resaving other fields.
	replay := h.InvokeTool(context.Background(), "user-1", "media_update", nil, j.New("next", frame))
	if replay.Get("error") != nil {
		t.Fatal(string(j.Encode(replay)))
	}
	row, err := h.media.Run(media.Record{"op": "get", "directory": directory, "id": "saved"})
	if err != nil || row.(media.Record)["filename"] != "newer.txt" {
		t.Fatal("Replay overwrote a later rename", row, err)
	}
	if _, err := h.media.Run(media.Record{"op": "update", "directory": directory, "id": "saved", "patch": media.Record{"description": "A newer decision"}}); err != nil {
		t.Fatal(err)
	}
	conflict := h.InvokeTool(context.Background(), "user-1", "media_update", nil, j.New("next", frame))
	if conflict.Get("error") != media.ErrMetadataChanged.Error() || objectValue(conflict.Get("next")).Get("completed") == nil {
		t.Fatal(string(j.Encode(conflict)))
	}
	row, err = h.media.Run(media.Record{"op": "get", "directory": directory, "id": "saved"})
	if err != nil || row.(media.Record)["description"] != "A newer decision" {
		t.Fatal("Old edit replaced newer metadata", row, err)
	}
}

func TestMediaMetadataPreparedSharedOwnerCannotBeRedirected(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	options := media.Record{"id": "same", "filename": "original.png", "mimeType": "image/png", "source": "tool", "provenance": media.Record{"tool": "generate_image"}}
	shared := filepath.Join(root, "users/clara/assets")
	owned := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(shared, strings.NewReader("shared"), options, 1000); err != nil {
		t.Fatal(err)
	}
	prepared := h.beginAssetTool(context.Background(), j.New("op", "media_update", "args", j.New("id", "same", "description", "Shared intent"), "callId", "shared-edit", "toolInvocation", j.New("user", "user-1", "name", "media_update")))
	if objectValue(prepared.Get("next")).Get("stage") != "asset-update" {
		t.Fatal("Shared fixture was not visible", string(j.Encode(prepared)))
	}
	if _, err := h.media.Publish(owned, strings.NewReader("owned"), options, 2000); err != nil {
		t.Fatal(err)
	}
	reply := h.InvokeTool(context.Background(), "user-1", "media_update", nil, j.New("next", prepared.Get("next")))
	if reply.Get("error") != media.ErrMetadataChanged.Error() {
		t.Fatal(string(j.Encode(reply)))
	}
	for _, dir := range []string{shared, owned} {
		row, err := h.media.Run(media.Record{"op": "get", "directory": dir, "id": "same"})
		if err != nil || row.(media.Record)["description"] != "" {
			t.Fatal("Prepared edit crossed its captured owner", row, err)
		}
	}
}

func TestAcceptedImportNeedsNeitherItsOldSourceNorAMetadataRewrite(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	source := filepath.Join(root, "original.txt")
	if err := os.WriteFile(source, []byte("Original bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	prepared := h.beginAssetTool(context.Background(), j.New("op", "save_media", "args", j.New("path", source), "now", float64(1000), "callId", "saved-import", "toolInvocation", j.New("user", "user-1", "name", "save_media")))
	pending := objectValue(prepared.Get("next"))
	id := objectValue(objectValue(pending.Get("assetImport")).Get("options")).Get("id")
	accepted := h.InvokeTool(context.Background(), "user-1", "save_media", nil, j.New("next", pending))
	if accepted.Get("error") != nil || objectValue(accepted.Get("next")).Get("stage") != "asset-result" {
		t.Fatal(string(j.Encode(accepted)))
	}
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Run(media.Record{"op": "update", "directory": directory, "id": id, "patch": media.Record{"filename": "newer.txt"}}); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", nil)
	defer replacement.Close()
	// Reconcile even a lost publication reply: the original planned immutable ID
	// supplies accepted bytes without reopening the vanished source.
	repaired := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "save_media", nil, j.New("next", pending))
	if repaired.Get("error") != nil || objectValue(objectValue(repaired.Get("result")).Get("data")).Get("id") != id {
		t.Fatal(string(j.Encode(repaired)))
	}
	row, err := replacement.media.Run(media.Record{"op": "get", "directory": directory, "id": id})
	if err != nil || row.(media.Record)["filename"] != "newer.txt" {
		t.Fatal("Import repair rewrote accepted metadata", row, err)
	}
	// A retained result uses its original projection despite a later rename.
	retained := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "save_media", nil, j.New("next", accepted.Get("next")))
	if objectValue(objectValue(retained.Get("result")).Get("data")).Get("filename") != "original.txt" {
		t.Fatal(string(j.Encode(retained)))
	}
}

func TestPreparedImageReuseKeepsItsChosenIdentityWhenTheSourceDisappears(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	image, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWYQAAAAASUVORK5CYII=")
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader(string(image)), media.Record{"id": "original-image", "filename": "original.png", "mimeType": "image/png", "buffer": true}, 1000); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "another.png")
	if err := os.WriteFile(source, image, 0600); err != nil {
		t.Fatal(err)
	}
	prepared := h.beginAssetTool(context.Background(), j.New("op", "view_image", "args", j.New("path", source), "now", float64(2000), "callId", "reuse-image", "toolInvocation", j.New("user", "user-1", "name", "view_image")))
	if objectValue(objectValue(objectValue(prepared.Get("next")).Get("assetImport")).Get("options")).Get("id") != "original-image" {
		t.Fatal("Reuse did not retain the original selection", string(j.Encode(prepared)))
	}
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", nil)
	defer replacement.Close()
	accepted := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "view_image", nil, j.New("next", prepared.Get("next")))
	if accepted.Get("error") != nil || objectValue(values(objectValue(accepted.Get("result")).Get("attachments"))[0]).Get("assetId") != "original-image" {
		t.Fatal(string(j.Encode(accepted)))
	}
	entries, err := os.ReadDir(directory)
	if err != nil || len(entries) != 2 {
		t.Fatal("Reuse created another publication", entries, err)
	}
}

func TestCodecFailureAndCancellationKeepAcceptedFrameIdentity(t *testing.T) {
	for _, failure := range []string{"provider", "cancel", "deleted"} {
		t.Run(failure, func(t *testing.T) {
			root := t.TempDir()
			app, _ := filepath.Abs("../../..")
			h := New(root, app, "user-1", nil)
			defer h.Close()
			directory := filepath.Join(root, "users/user-1/assets")
			if _, err := h.media.Publish(directory, strings.NewReader("first"), media.Record{"id": "first-frame", "filename": "first.png", "mimeType": "image/png"}, 1000); err != nil {
				t.Fatal(err)
			}
			prepared := h.beginAssetTool(context.Background(), j.New("op", "media_extract_frames", "args", j.New("id", "source"), "callId", "partial-codec", "toolInvocation", j.New("user", "user-1", "name", "media_extract_frames")))
			accepted := h.InvokeTool(context.Background(), "user-1", "media_extract_frames", nil, j.New("next", prepared.Get("next"), "outcome", j.New("result", "first-frame")))
			saved := h.InvokeTool(context.Background(), "user-1", "media_extract_frames", nil, j.New("next", accepted.Get("next")))
			cancelled, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := context.Background()
			if failure == "cancel" {
				cancel()
				ctx = cancelled
			}
			next := h.InvokeTool(ctx, "user-1", "media_extract_frames", nil, j.New("next", saved.Get("next")))
			if failure == "provider" {
				if objectValue(objectValue(next.Get("next")).Get("effect")).Get("kind") != "media-process" {
					t.Fatal(string(j.Encode(next)))
				}
				next = h.InvokeTool(ctx, "user-1", "media_extract_frames", nil, j.New("next", next.Get("next"), "outcome", j.New("error", "Codec failed", "published", true)))
			}
			if failure == "deleted" {
				if _, err := h.media.Publish(directory, strings.NewReader("last"), media.Record{"id": "last-frame", "filename": "last.png", "mimeType": "image/png"}, 2000); err != nil {
					t.Fatal(err)
				}
				next = h.InvokeTool(ctx, "user-1", "media_extract_frames", nil, j.New("next", next.Get("next"), "outcome", j.New("result", "last-frame")))
				deleteToolMediaFixture(t, h, directory, "last-frame")
				next = h.InvokeTool(ctx, "user-1", "media_extract_frames", nil, j.New("next", next.Get("next")))
				if next.Get("error") != media.ErrPublicationDeleted.Error() {
					t.Fatal(string(j.Encode(next)))
				}
			}
			if next.Get("error") == nil || len(values(objectValue(next.Get("result")).Get("attachments"))) != 1 || objectValue(values(objectValue(next.Get("result")).Get("attachments"))[0]).Get("assetId") != "first-frame" {
				t.Fatal(string(j.Encode(next)))
			}
			replacement := New(root, app, "user-1", nil)
			defer replacement.Close()
			replay := replacement.InvokeTool(ctx, "user-1", "media_extract_frames", nil, j.New("next", next.Get("next")))
			if !j.DeepEqual(replay.Get("result"), next.Get("result")) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("Replay repeated an accepted frame", string(j.Encode(replay)))
			}
		})
	}
}

func TestLostImportPublicationCannotRecreateAnExplicitlyDeletedAsset(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	source := filepath.Join(root, "source.txt")
	if err := os.WriteFile(source, []byte("Saved once"), 0600); err != nil {
		t.Fatal(err)
	}
	prepared := h.beginAssetTool(context.Background(), j.New("op", "save_media", "args", j.New("path", source), "now", float64(1000), "callId", "deleted-import", "toolInvocation", j.New("user", "user-1", "name", "save_media")))
	frame := objectValue(prepared.Get("next"))
	id := objectValue(objectValue(frame.Get("assetImport")).Get("options")).Get("id")
	accepted := h.InvokeTool(context.Background(), "user-1", "save_media", nil, j.New("next", frame))
	if accepted.Get("error") != nil {
		t.Fatal(string(j.Encode(accepted)))
	}
	directory := filepath.Join(root, "users/user-1/assets")
	deleteToolMediaFixture(t, h, directory, id)
	replacement := New(root, app, "user-1", nil)
	defer replacement.Close()
	if err := replacement.observeMedia(h.mediaCheckpoint()); err != nil {
		t.Fatal(err)
	}
	// The tool still has its prepared frame, not the lost accepted result.
	resumed := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "save_media", nil, j.New("next", frame))
	if resumed.Get("error") == nil {
		t.Fatal("Deleted asset was recreated by an old import", string(j.Encode(resumed)))
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), stringValue(id)+".") {
			t.Fatal("Deleted publication was recreated", entry.Name())
		}
	}
}

func deleteToolMediaFixture(t *testing.T, h *Handler, directory string, id any) {
	t.Helper()
	q := media.Record{"op": "begin-delete", "directory": directory, "usersDirectory": filepath.Join(h.root, "users"), "id": id, "now": 2000, "references": media.Record{"assets": []any{}, "pending": ""}}
	intent, err := h.media.Run(q)
	if err != nil {
		t.Fatal(err)
	}
	q["op"], q["deletion"] = "finish-delete", plainMedia(orderedMedia(intent))
	if _, err := h.media.Run(q); err != nil {
		t.Fatal(err)
	}
	q["op"] = "complete-delete"
	if _, err := h.media.Run(q); err != nil {
		t.Fatal(err)
	}
}

func TestPreparedMediaEditWaitsForItsKnownMissingMetadata(t *testing.T) {
	root := t.TempDir()
	app, _ := filepath.Abs("../../..")
	h := New(root, app, "user-1", nil)
	defer h.Close()
	directory := filepath.Join(root, "users/user-1/assets")
	if _, err := h.media.Publish(directory, strings.NewReader("saved"), media.Record{"id": "saved", "filename": "saved.txt", "mimeType": "text/plain"}, 1000); err != nil {
		t.Fatal(err)
	}
	prepared := h.beginAssetTool(context.Background(), j.New("op", "media_update", "args", j.New("id", "saved", "description", "Pending edit"), "callId", "missing-edit", "toolInvocation", j.New("user", "user-1", "name", "media_update")))
	path := filepath.Join(directory, "saved.meta.json")
	if err := os.Rename(path, path+"-held"); err != nil {
		t.Fatal(err)
	}
	replacement := New(root, app, "user-1", nil)
	defer replacement.Close()
	pending := replacement.InvokeTool(context.Background(), "user-1", "media_update", nil, j.New("next", prepared.Get("next")))
	if pending.Get("storage") != true || objectValue(pending.Get("next")).Get("completed") != nil {
		t.Fatal("Known missing metadata became not-found", string(j.Encode(pending)))
	}
	if err := os.Rename(path+"-held", path); err != nil {
		t.Fatal(err)
	}
	repaired := invokeUntilCompleted(t, replacement, context.Background(), "user-1", "media_update", nil, j.New("next", pending.Get("next")))
	if repaired.Get("error") != nil || objectValue(repaired.Get("result")).Get("ok") != true {
		t.Fatal(string(j.Encode(repaired)))
	}
}
