package domains

import (
	"bytes"
	"context"
	"encoding/base64"

	"net/http"

	"path/filepath"

	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeGenerationQueriesUseCanonicalJobsAndRejectOtherContexts(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("Creation lookup invoked inference") })
	ids := map[string]string{}
	for _, name := range []string{"library", "private", "foreign", "ordinary"} {
		owner := j.New("userId", "user-1", "runId", generationPrefix+name, "workspace", h.root)
		if name == "private" {
			owner.Set("sessionId", "chat")
		}
		if name == "foreign" {
			owner.Set("userId", "user-2")
		}
		tool := "generate_image"
		if name == "ordinary" {
			tool = "read_file"
		}
		if name == "private" {
			if _, err := h.conversationState("mutation", j.New("command", "create", "directory", filepath.Join(h.root, "users", "user-1", "chats"), "sessionId", "chat", "userId", "user-1", "name", "Private", "now", float64(1000))); err != nil {
				t.Fatal(err)
			}
		}
		value, err := h.jobCall("user-1", "create", j.New("name", tool, "callId", name, "args", j.New("model", "frozen-model", "prompt", "Original prompt"), "owner", owner, "resources", []any{}, "dependencies", []any{}))
		if err != nil {
			t.Fatal(err)
		}
		ids[name] = stringValue(objectValue(value).Get("id"))
	}
	view, err := h.generationJob(t.Context(), "user-1", ids["library"])
	if err != nil || view.Get("model") != "frozen-model" || view.Get("prompt") != "Original prompt" || view.Get("status") != "queued" {
		t.Fatal(view, err)
	}
	for _, name := range []string{"private", "foreign", "ordinary"} {
		if _, err := h.generationJob(t.Context(), "user-1", ids[name]); err == nil || err.Error() != "Creation not found" {
			t.Fatal(name, err)
		}
	}
	views, err := h.generationJobs(t.Context(), "user-1")
	if err != nil || len(views) != 1 || objectValue(views[0]).Get("id") != ids["library"] {
		t.Fatal(views, err)
	}
}

func TestNativeGenerationDeduplicationReusesPublishedOutputWithoutEnqueue(t *testing.T) {
	f := newImageRenderFixture(t)
	h := f.x.handler
	args := j.New("model", "retired-model", "prompt", "Original prompt")
	hash, err := mediaFingerprint(args)
	if err != nil {
		t.Fatal(err)
	}
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	provenance := media.Record{"tool": "generate_image", "invocation_id": generationPrefix + "request:create", "job_id": "original-job", "request_sha256": hash, "parameters": plainMedia(args)}
	if _, err := h.media.Publish(filepath.Join(h.root, "users", "user-1", "assets"), bytes.NewReader(pixels), media.Record{"id": "original-output", "filename": "original.png", "mimeType": "image/png", "provenance": provenance}, 1000); err != nil {
		t.Fatal(err)
	}
	view, err := f.x.dispatchGeneration(context.Background(), "user-1", "generate_image", args, "request")
	if err != nil || view.Get("id") != "original-job" || !j.DeepEqual(view.Get("assetIds"), []any{"original-output"}) || f.processes != 0 {
		t.Fatal(view, err, f.processes)
	}
	args.Set("prompt", "Different prompt")
	if _, err := f.x.dispatchGeneration(context.Background(), "user-1", "generate_image", args, "request"); err == nil || err.Error() != "Request ID already used for different generation options" {
		t.Fatal(err)
	}
}

func TestGenerationFingerprintIgnoresObjectOrderButKeepsExactPromptsAndReferenceOrder(t *testing.T) {
	hash := func(value *j.Object) string {
		t.Helper()
		result, err := mediaFingerprint(value)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	first := j.New("model", "krea", "parameters", j.New("seed", -1, "steps", 8), "references", []any{"a", "b"})
	reordered := j.New("references", []any{"a", "b"}, "parameters", j.New("steps", 8, "seed", -1), "model", "krea")
	if hash(first) != hash(reordered) {
		t.Fatal("Equivalent object order created another generation identity")
	}
	if hash(j.New("prompt", "a")) == hash(j.New("prompt", "b")) || hash(j.New("references", []any{"a", "b"})) == hash(j.New("references", []any{"b", "a"})) {
		t.Fatal("Meaningful prompt or reference order lost its generation identity")
	}
}
