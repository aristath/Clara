package domains

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestGenerationViewsMatchIndependentTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/generation-views-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "67874fb5a9507f6520112388a827fd5149c5c8c7" || fixture.Get("node") != "v24.22.2" || len(values(fixture.Get("cases"))) != 14 {
		t.Fatal("Changed generation view capture provenance")
	}
	for _, entry := range values(fixture.Get("cases")) {
		row := objectValue(entry)
		t.Run(stringValue(row.Get("name")), func(t *testing.T) {
			var actual any
			var failure error
			if row.Get("op") == "jobs" {
				views := []any{}
				for _, entry := range libraryGenerations(values(row.Get("jobs")), "user-1") {
					if objectValue(entry).Get("status") == "queued" || objectValue(entry).Get("status") == "running" || objectValue(entry).Get("status") == "pending" {
						views = append(views, generationView(objectValue(entry)))
					}
				}
				actual = views
			} else {
				var job *j.Object
				for _, entry := range values(row.Get("jobs")) {
					if objectValue(entry).Get("id") == row.Get("id") {
						job = objectValue(entry)
						break
					}
				}
				if job != nil {
					if libraryGeneration(job, "user-1") {
						actual = generationView(job)
					} else {
						failure = errors.New("Creation not found")
					}
				} else {
					var records []media.VisibleRecord
					if err := decode(row.Get("records"), &records); err != nil {
						t.Fatal(err)
					}
					view, _ := generationOutput(records, "job_id", row.Get("id"))
					if view == nil {
						failure = errors.New("Creation is no longer pending")
					} else {
						actual = view
					}
				}
			}
			if row.Has("error") {
				if failure == nil || failure.Error() != row.Get("error") {
					t.Fatal(failure, row.Get("error"))
				}
				return
			}
			if failure != nil || !reflect.DeepEqual(plainMedia(actual), plainMedia(row.Get("result"))) {
				t.Fatal("Creation view changed", string(j.Encode(actual)), failure, string(j.Encode(row.Get("result"))))
			}
		})
	}
}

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
