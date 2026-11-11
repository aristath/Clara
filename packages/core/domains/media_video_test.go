package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func newVideoRenderFixture(t *testing.T, serve func(http.ResponseWriter, *http.Request)) *imageRenderFixture {
	t.Helper()
	f := newImageRenderFixture(t)
	provider := videoProviderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			jsonResponse(w, 200, videoTestHealth())
			return
		}
		serve(w, r)
	})
	h := f.x.handler
	app := t.TempDir()
	data := filepath.Join(app, "data")
	if err := os.Mkdir(data, 0700); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(h.appRoot, "data"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() == "runtime.json" {
			continue
		}
		if err := os.Symlink(filepath.Join(h.appRoot, "data", entry.Name()), filepath.Join(data, entry.Name())); err != nil {
			t.Fatal(err)
		}
	}
	config, err := h.mediaRuntime()
	if err != nil {
		t.Fatal(err)
	}
	objectValue(config.Get("services")).Merge(j.New("videoBaseUrl", provider.baseURL, "inferenceGpuReleaseUrl", ""))
	if err := os.WriteFile(filepath.Join(data, "runtime.json"), j.Encode(config), 0600); err != nil {
		t.Fatal(err)
	}
	h.appRoot = app
	args := videoTestRequest()
	args.Del("id")
	args.Set("parameters", j.New("prompt", "Original prompt"))
	profile, err := f.x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	f.job, err = profile.Enqueue(j.New("name", "video_render", "callId", "video", "args", args, "owner", j.New("userId", "user-1", "runId", "video-run", "profile", "chat", "workspace", h.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestNativeVideoRenderFreezesReferenceBytesBeforeUncertainSubmission(t *testing.T) {
	var posts atomic.Int32
	var submitted *j.Object
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.WriteHeader(404)
			return
		}
		posts.Add(1)
		input, err := body(r)
		if err != nil {
			t.Error(err)
		}
		submitted = input
		w.WriteHeader(500)
		fmt.Fprint(w, "lost after acceptance")
	})
	source := filepath.Join(t.TempDir(), "source.png")
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	if err := os.WriteFile(source, pixels, 0600); err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("args")).Set("start_frame", source)
	value, err := f.x.renderVideo(t.Context(), f.job)
	if err != nil || objectValue(value).Get("ok") != true || posts.Load() != 1 {
		t.Fatal(value, err, posts.Load())
	}
	first := string(j.Encode(submitted))
	checkpoint, err := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "video-submission.json")
	if err != nil || string(j.Encode(objectValue(checkpoint).Get("input"))) != first {
		t.Fatal("Frozen request was not retained before POST", checkpoint, err)
	}
	if objectValue(submitted.Get("start_frame")).Get("base64") != imageRenderPixels || submitted.Get("id") != f.job.Get("id") || submitted.Has("parameters") {
		t.Fatal(string(j.Encode(submitted)))
	}
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	value, err = f.x.renderVideo(t.Context(), f.job)
	if err != nil || objectValue(value).Get("ok") != true || posts.Load() != 2 || string(j.Encode(submitted)) != first {
		t.Fatal("Recovery changed request or reread deleted source", value, err, posts.Load())
	}
}

func TestNativeVideoRenderNeverResubmitsAcceptedMissingJob(t *testing.T) {
	var posts atomic.Int32
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			posts.Add(1)
		}
		w.WriteHeader(404)
	})
	if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("video-submission.json", j.New("accepted", true))); err != nil {
		t.Fatal(err)
	}
	value, err := f.x.renderVideo(t.Context(), f.job)
	result := objectValue(value)
	if err != nil || result.Get("ok") != false || objectValue(result.Get("data")).Get("outcomeUnknown") != true || posts.Load() != 0 {
		t.Fatal(value, err, posts.Load())
	}
}

func TestNativeVideoRenderCancellationBeforeSubmissionMakesNoBackendRequest(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Cancelled video contacted backend") })
	f.job.Set("cancelRequested", true)
	value, err := f.x.renderVideo(t.Context(), f.job)
	if err != nil || objectValue(objectValue(value).Get("data")).Get("cancelled") != true {
		t.Fatal(value, err)
	}
}

func TestNativeVideoRuntimeConfigurationRecoversWithoutFailingAcceptedWork(t *testing.T) {
	for _, damaged := range []string{"missing", "{damaged", "null"} {
		t.Run(damaged, func(t *testing.T) {
			var posts atomic.Int32
			f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
				posts.Add(1)
				input, err := body(r)
				if err != nil {
					t.Error(err)
				}
				jsonResponse(w, 202, j.New("id", input.Get("id"), "status", "queued"))
			})
			path := filepath.Join(f.x.handler.appRoot, "data/runtime.json")
			original, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if damaged == "missing" {
				err = os.Remove(path)
			} else {
				err = os.WriteFile(path, []byte(damaged), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			_, err = f.x.renderVideo(t.Context(), f.job)
			var unavailable *conversations.JobStorageError
			if !errors.As(err, &unavailable) || posts.Load() != 0 {
				t.Fatal("Unavailable runtime configuration became a definitive job failure or empty defaults", err, posts.Load())
			}
			if err := os.WriteFile(path, original, 0600); err != nil {
				t.Fatal(err)
			}
			result, err := f.x.renderVideo(t.Context(), f.job)
			if err != nil || objectValue(result).Get("ok") != true || posts.Load() != 1 {
				t.Fatal("Repair did not resume the original generation", result, err, posts.Load())
			}
		})
	}
}

func TestNativeVideoRenderChecksDurableCancellationAfterHealth(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Old backend contacted") })
	var health atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" {
			t.Error("Cancelled generation reached POST", r.URL.Path)
			w.WriteHeader(500)
			return
		}
		health.Add(1)
		if _, err := f.x.jobCall("user-1", "requestCancellation", f.job.Get("id")); err != nil {
			t.Error(err)
		}
		jsonResponse(w, 200, videoTestHealth())
	}))
	defer server.Close()
	config, err := f.x.handler.mediaRuntime()
	if err != nil {
		t.Fatal(err)
	}
	objectValue(config.Get("services")).Set("videoBaseUrl", server.URL)
	if err := os.WriteFile(filepath.Join(f.x.handler.appRoot, "data", "runtime.json"), j.Encode(config), 0600); err != nil {
		t.Fatal(err)
	}
	value, err := f.x.renderVideo(t.Context(), f.job)
	checkpoint, failure := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "video-submission.json")
	if err != nil || failure != nil || objectValue(objectValue(value).Get("data")).Get("cancelled") != true || health.Load() != 1 || !objectValue(checkpoint).Has("input") {
		t.Fatal("Late cancellation lost its frozen request or dispatched work", value, checkpoint, err, failure, health.Load())
	}
}

func TestNativeVideoRenderRetainsHandleWhenPOSTReplyIsLostDuringAbort(t *testing.T) {
	ctx, abort := context.WithCancel(t.Context())
	defer abort()
	var posts atomic.Int32
	var f *imageRenderFixture
	f = newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		if _, err := f.x.jobCall("user-1", "requestCancellation", f.job.Get("id")); err != nil {
			t.Error(err)
		}
		abort()
		connection, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		_ = connection.Close()
	})
	result, err := f.x.renderVideo(ctx, f.job)
	checkpoint, failure := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "video-submission.json")
	if err != nil || failure != nil || objectValue(result).Get("ok") != true || objectValue(objectValue(result).Get("data")).Get("video_job_id") != f.job.Get("id") || posts.Load() != 1 || objectValue(objectValue(checkpoint).Get("input")).Get("id") != f.job.Get("id") {
		t.Fatal("Abort lost an uncertain accepted handle or repeated its POST", result, checkpoint, err, failure, posts.Load())
	}
}

func TestNativeVideoRenderDoesNotResubmitCancelledUnacceptedCheckpoint(t *testing.T) {
	for _, source := range []string{"snapshot", "ledger", "during-observation"} {
		t.Run(source, func(t *testing.T) {
			var f *imageRenderFixture
			f = newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					t.Error("Cancelled checkpoint resubmitted", r.Method)
				}
				if source == "during-observation" {
					if _, err := f.x.jobCall("user-1", "requestCancellation", f.job.Get("id")); err != nil {
						t.Error(err)
					}
				}
				w.WriteHeader(404)
			})
			if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("video-submission.json", j.New("input", j.New("id", f.job.Get("id"), "prompt", "Frozen")))); err != nil {
				t.Fatal(err)
			}
			if source == "snapshot" {
				f.job.Set("cancelRequested", true)
			} else if source == "ledger" {
				if _, err := f.x.jobCall("user-1", "requestCancellation", f.job.Get("id")); err != nil {
					t.Fatal(err)
				}
			}
			result, err := f.x.renderVideo(t.Context(), f.job)
			if err != nil || objectValue(objectValue(result).Get("data")).Get("cancelled") != true {
				t.Fatal("Durable cancellation did not suppress an unaccepted POST", result, err)
			}
		})
	}
}

func TestNativeVideoRenderKeepsNineReferenceBytesInOrder(t *testing.T) {
	var posts atomic.Int32
	var submitted *j.Object
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		var err error
		submitted, err = body(r)
		if err != nil {
			t.Error(err)
		}
		jsonResponse(w, 202, j.New("id", submitted.Get("id"), "status", "queued"))
	})
	paths, expected := []any{}, []any{}
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	for index := range 9 {
		data := append(append([]byte{}, pixels...), byte(index))
		path := filepath.Join(t.TempDir(), "frame.png")
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		paths = append(paths, path)
		expected = append(expected, j.New("mime", "image/png", "base64", base64.StdEncoding.EncodeToString(data)))
	}
	objectValue(f.job.Get("args")).Set("reference_images", paths)
	result, err := f.x.renderVideo(t.Context(), f.job)
	if err != nil || objectValue(result).Get("ok") != true || posts.Load() != 1 || !j.DeepEqual(submitted.Get("reference_images"), expected) || submitted.Get("prompt") != "A boat" {
		t.Fatal("Reference bytes/order or literal prompt changed", result, submitted, err, posts.Load())
	}
}

func TestNativeVideoRenderObservesAcceptedCancellationAndResumesFrozenPrePostRequest(t *testing.T) {
	for _, accepted := range []bool{false, true} {
		t.Run(fmt.Sprintf("accepted=%t", accepted), func(t *testing.T) {
			var posts atomic.Int32
			var submitted *j.Object
			f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet {
					if accepted {
						jsonResponse(w, 200, j.New("id", filepath.Base(r.URL.Path), "status", "running"))
					} else {
						w.WriteHeader(404)
					}
					return
				}
				posts.Add(1)
				var err error
				submitted, err = body(r)
				if err != nil {
					t.Error(err)
				}
				jsonResponse(w, 202, j.New("id", submitted.Get("id"), "status", "queued"))
			})
			frozen := videoTestRequest().Merge(j.New("id", f.job.Get("id"), "start_frame", j.New("mime", "image/png", "base64", imageRenderPixels)))
			checkpoint := j.New("input", frozen)
			if accepted {
				checkpoint = j.New("accepted", true)
				f.job.Set("cancelRequested", true)
			}
			objectValue(f.job.Get("args")).Set("start_frame", "/removed-after-freeze.png")
			if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("video-submission.json", checkpoint)); err != nil {
				t.Fatal(err)
			}
			result, err := f.x.renderVideo(t.Context(), f.job)
			if err != nil || objectValue(result).Get("ok") != true || accepted && posts.Load() != 0 || !accepted && (posts.Load() != 1 || !j.DeepEqual(submitted, frozen)) {
				t.Fatal("Recovery reread sources, changed a frozen request or resubmitted accepted work", result, submitted, err, posts.Load())
			}
			retained, err := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "video-submission.json")
			if err != nil || !j.DeepEqual(retained, j.New("accepted", true)) {
				t.Fatal("Acceptance did not release frozen input bytes", retained, err)
			}
		})
	}
}

func videoOutputFixture(t *testing.T, id string) *j.Object {
	t.Helper()
	folder := t.TempDir()
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	for name, data := range map[string][]byte{"video.mp4": []byte("controlled video bytes"), "preview.png": pixels, "prompt.txt": []byte("Recorded backend prompt\n"), "settings.json": []byte(`{"seed":17,"model":"retained-model"}`)} {
		if err := os.WriteFile(filepath.Join(folder, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return j.New("id", id, "status", "succeeded", "result", j.New("video_path", filepath.Join(folder, "video.mp4"), "thumbnail_path", filepath.Join(folder, "preview.png"), "width", 1024, "height", 608, "duration_seconds", 4))
}

func TestNativeVideoCompletionPublishesVideoThumbnailAndRecordedProvenanceOnce(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Completed receipt called backend again") })
	status := videoOutputFixture(t, stringValue(f.job.Get("id")))
	origin, err := f.x.videoOrigin(f.job)
	if err != nil {
		t.Fatal(err)
	}
	first, err := f.x.completeVideo(t.Context(), f.job, status, origin)
	if err != nil || first.Get("ok") != true || len(values(first.Get("attachments"))) != 1 || f.displays != 1 {
		t.Fatal(first, err, f.displays)
	}
	value, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
	if err != nil {
		t.Fatal(err)
	}
	rows := value.([]media.VisibleRecord)
	if len(rows) != 2 {
		t.Fatal("Duplicate or missing output publication", rows)
	}
	for _, row := range rows {
		record := objectValue(orderedMedia(row.Record))
		provenance := objectValue(record.Get("provenance"))
		if provenance.Get("prompt") != "Recorded backend prompt" || provenance.Get("backend_job_id") != status.Get("id") || objectValue(provenance.Get("parameters")).Get("seed") != float64(17) {
			t.Fatal(string(j.Encode(record)))
		}
		if record.Get("mimeType") == "video/mp4" && len(values(record.Get("ownedAssetIds"))) != 1 {
			t.Fatal("Preview relationship missing", string(j.Encode(record)))
		}
	}
	for _, key := range []string{"video_path", "thumbnail_path"} {
		if err := os.Remove(stringValue(objectValue(status.Get("result")).Get(key))); err != nil {
			t.Fatal(err)
		}
	}
	second, err := f.x.completeVideo(t.Context(), f.job, status, origin)
	if err != nil || objectValue(second.Get("data")).Get("asset_id") != objectValue(first.Get("data")).Get("asset_id") || objectValue(second.Get("data")).Get("thumbnail_asset_id") != objectValue(first.Get("data")).Get("thumbnail_asset_id") || f.displays != 1 {
		t.Fatal("Recovery did not reuse saved assets/receipt", second, err, f.displays)
	}
}

func TestNativeVideoCompletionRepairsPartialPublicationUsingSameSavedIDs(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Publication repair called backend") })
	status := videoOutputFixture(t, stringValue(f.job.Get("id")))
	origin, err := f.x.videoOrigin(f.job)
	if err != nil {
		t.Fatal(err)
	}
	preview := stringValue(objectValue(status.Get("result")).Get("thumbnail_path"))
	if err := os.Rename(preview, preview+".offline"); err != nil {
		t.Fatal(err)
	}
	_, err = f.x.completeVideo(t.Context(), f.job, status, origin)
	var unavailable *conversations.JobStorageError
	if !errors.As(err, &unavailable) || f.displays != 0 {
		t.Fatal(err, f.displays)
	}
	checkpoint, err := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "video-submission.json")
	if err != nil {
		t.Fatal(err)
	}
	ids := objectValue(objectValue(checkpoint).Get("assets"))
	if ids.Get("video") == nil || ids.Get("thumbnail") == nil {
		t.Fatal("Publication identities not retained", checkpoint)
	}
	if err := os.Rename(preview+".offline", preview); err != nil {
		t.Fatal(err)
	}
	result, err := f.x.completeVideo(t.Context(), f.job, status, origin)
	if err != nil || result.Get("ok") != true || objectValue(result.Get("data")).Get("asset_id") != ids.Get("video") || objectValue(result.Get("data")).Get("thumbnail_asset_id") != ids.Get("thumbnail") {
		t.Fatal(result, err, checkpoint)
	}
	visible, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
	if err != nil || len(visible.([]media.VisibleRecord)) != 2 {
		t.Fatal(visible, err)
	}
}

func TestNativeVideoCompletionKeepsCancelledFailedAndUnknownOutcomes(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Terminal receipt contacted backend") })
	for _, status := range []string{"queued", "running", "cancelled", "failed", "unknown"} {
		result, err := f.x.completeVideo(context.Background(), f.job, j.New("id", "backend", "status", status), j.New())
		if status == "queued" || status == "running" {
			if err != nil || result != nil {
				t.Fatal("Incomplete video invented a result", result, err)
			}
			continue
		}
		if err != nil || result.Get("ok") != false || objectValue(result.Get("data")).Get("cancelled") != (status == "cancelled") || objectValue(result.Get("data")).Get("outcomeUnknown") != (status == "unknown") {
			t.Fatal(result, err)
		}
	}
	if f.displays != 0 {
		t.Fatal("Non-successful video displayed an attachment")
	}
	result, err := f.x.completeVideo(context.Background(), f.job, j.New("id", "backend", "model", "wan-remix", "status", "failed", "error", "Unknown encoder 'libx264'"), j.New())
	if err != nil || objectValue(result.Get("data")).Get("model") != "wan-remix" || !strings.Contains(stringValue(result.Get("text")), "wan-remix") || !strings.Contains(stringValue(result.Get("text")), "Unknown encoder 'libx264'") {
		t.Fatal("failure lost the actual model or encoder error", result, err)
	}
}

func TestNativeVideoPublicationPreservesPublicationAndOfflineDisplay(t *testing.T) {
	for _, offline := range []bool{false, true} {
		t.Run(fmt.Sprintf("offline=%t", offline), func(t *testing.T) {
			f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Completed video contacted backend") })
			if offline {
				f.displayError = "Phone offline"
			}
			status := videoOutputFixture(t, stringValue(f.job.Get("id")))
			origin := j.New("tool", "generate_video", "prompt", nil, "parameters", j.New())
			result, err := f.x.completeVideo(t.Context(), f.job, status, origin)
			data := objectValue(result.Get("data"))
			attachments := values(result.Get("attachments"))
			if err != nil || result.Get("ok") != true || f.displays != 1 || len(attachments) != 1 || objectValue(attachments[0]).Get("assetId") != data.Get("asset_id") || !strings.HasSuffix(stringValue(data.Get("url")), stringValue(data.Get("asset_id"))) || !strings.HasSuffix(stringValue(data.Get("thumbnail_url")), stringValue(data.Get("thumbnail_asset_id"))) {
				t.Fatal(result, err, f.displays)
			}
			if offline && (!strings.Contains(stringValue(result.Get("text")), "Do not regenerate") || objectValue(data.Get("display")).Get("ok") != false) {
				t.Fatal("Offline display discarded the saved result or omitted repair guidance", result)
			}
			visible, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
			if err != nil || len(visible.([]media.VisibleRecord)) != 2 {
				t.Fatal(visible, err)
			}
		})
	}
}

func TestNativeVideoPollDropsFrozenSourcesOnlyAfterBackendAcceptance(t *testing.T) {
	var gets atomic.Int32
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Error("Observation resubmitted a generation", r.Method)
		}
		gets.Add(1)
		jsonResponse(w, 200, j.New("id", filepath.Base(r.URL.Path), "status", "running"))
	})
	id := f.job.Get("id")
	f.job.Set("external", []any{j.New("kind", "video", "id", id)})
	if _, err := f.x.jobCall("user-1", "saveCheckpoint", id, j.New("video-submission.json", j.New("input", j.New("id", id, "source", "frozen bytes")))); err != nil {
		t.Fatal(err)
	}
	result, err := f.x.pollVideo(t.Context(), f.job)
	checkpoint, failure := f.x.jobCall("user-1", "readCheckpoint", id, "video-submission.json")
	if err != nil || failure != nil || result != nil || gets.Load() != 1 || !j.DeepEqual(checkpoint, j.New("accepted", true)) {
		t.Fatal("Accepted observation lost its identity or kept frozen bytes", result, checkpoint, err, failure, gets.Load())
	}
}

func TestNativeVideoOriginKeepsPublicJobAndExpandedParameters(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Origin lookup called backend") })
	if _, err := f.x.handler.conversationState("mutation", j.New("command", "create", "directory", filepath.Join(f.x.handler.root, "users", "user-1", "chats"), "sessionId", "chat", "userId", "user-1", "name", "Original", "now", float64(1000))); err != nil {
		t.Fatal(err)
	}
	args := j.New("prompt", "Original scene")
	original, err := f.x.jobCall("user-1", "create", j.New("name", "generate_video", "callId", "public-call", "args", args, "owner", j.New("userId", "user-1", "runId", "chat-run", "sessionId", "chat", "workspace", f.x.handler.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("owner")).Set("runId", objectValue(original).Get("id"))
	objectValue(f.job.Get("args")).Merge(j.New("prompt", "Expanded scene", "parameters", j.New("prompt", "Expanded scene", "start_frame", "opening")))
	origin, err := f.x.videoOrigin(f.job)
	hash, failure := mediaFingerprint(args)
	if err != nil || failure != nil || origin.Get("tool") != "generate_video" || origin.Get("job_id") != objectValue(original).Get("id") || origin.Get("invocation_id") != "chat-run:public-call" || origin.Get("session_id") != "chat" || origin.Get("request_sha256") != hash || objectValue(origin.Get("parameters")).Get("start_frame") != "opening" {
		t.Fatal(origin, err, failure)
	}
}

func TestNativeVideoCompletionPreservesDamagedPublicationCheckpoint(t *testing.T) {
	for _, retained := range []any{"damaged", j.New("accepted", true, "assets", "damaged"), j.New("accepted", true, "assets", j.New("video", "same", "thumbnail", "same"))} {
		t.Run(string(j.Encode(retained)), func(t *testing.T) {
			f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Damaged publication called backend") })
			status := videoOutputFixture(t, stringValue(f.job.Get("id")))
			if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("video-submission.json", retained)); err != nil {
				t.Fatal(err)
			}
			_, err := f.x.completeVideo(t.Context(), f.job, status, j.New())
			var unavailable *conversations.JobStorageError
			if !errors.As(err, &unavailable) {
				t.Fatal("Damaged checkpoint became a fresh publication", err)
			}
			checkpoint, err := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "video-submission.json")
			if err != nil || string(j.Encode(checkpoint)) != string(j.Encode(retained)) || f.displays != 0 {
				t.Fatal("Damaged checkpoint was overwritten", checkpoint, err, f.displays)
			}
			visible, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
			if err != nil || len(visible.([]media.VisibleRecord)) != 0 {
				t.Fatal("Damaged checkpoint published outputs", visible, err)
			}
		})
	}
}
