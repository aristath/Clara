package domains

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Keep the original image-render.test.ts contracts while moving the controlled
// capability below orchestration: files, checkpoints and publication are real.
type imageRenderFixture struct {
	x                   *executionRuntime
	job                 *j.Object
	processes, displays int
	physical            map[string]*j.Object
	run                 func(*j.Object) (*j.Object, error)
	displayError        string
}

const imageRenderPixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="

func newImageRenderFixture(t *testing.T) *imageRenderFixture {
	t.Helper()
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("image rendering invoked a model") })
	f := &imageRenderFixture{physical: map[string]*j.Object{}}
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action != "jobProvider" {
			return original(ctx, action, user, args)
		}
		id := stringValue(q.Get("id"))
		if q.Get("command") == "list" {
			calls := []any{}
			for id, value := range f.physical {
				calls = append(calls, value.Copy().Merge(j.New("id", id)))
			}
			return j.New("host", "image-provider", "calls", calls), nil
		}
		if q.Get("command") == "ack" {
			delete(f.physical, id)
		}
		if q.Get("command") == "start" && f.physical[id] == nil {
			effect := objectValue(objectValue(q.Get("input")).Get("effect"))
			var result any
			switch effect.Get("kind") {
			case "playbook-record":
				result = []any{[]any{}}
			case "playbook-process":
				f.processes++
				var err error
				result, err = f.run(objectValue(effect.Get("request")))
				if err != nil {
					return nil, err
				}
			case "display-request":
				f.displays++
				result = j.New()
			default:
				t.Fatalf("Unexpected physical capability: %s", j.Encode(effect))
			}
			reply := j.New("host", "image-provider", "status", "done", "receipt", id, "input", q.Get("input"), "value", result)
			if effect.Get("kind") == "display-request" && f.displayError != "" {
				reply.Set("failure", j.New("message", f.displayError))
			}
			f.physical[id] = reply
		}
		if saved := f.physical[id]; saved != nil {
			return saved.Copy(), nil
		}
		return j.New("host", "image-provider", "status", "missing"), nil
	}
	f.run = func(request *j.Object) (*j.Object, error) {
		path := filepath.Join(stringValue(request.Get("cwd")), "output.png")
		pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
		if err := os.WriteFile(path, pixels, 0600); err != nil {
			return nil, err
		}
		code := 0
		return wireObject(process.Result{ExitCode: &code, StdoutBytes: j.Encode(j.New("path", path, "mimeType", "image/png", "job_id", "backend-job", "parameters", j.New("seed", 9, "weights", j.New("models/checkpoint", j.New("sha256", "qualified", "size", 100)))))}), nil
	}
	var err error
	f.x, err = h.executionOwner(t.Context(), j.New("executionHost", "image-provider"))
	if err != nil {
		t.Fatal(err)
	}
	profile, err := f.x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	f.job, err = profile.Enqueue(j.New("name", "image_render", "callId", "render", "owner", j.New("userId", "user-1", "runId", "playbook-run", "profile", "chat", "workspace", h.root), "resources", []any{}, "dependencies", []any{}, "args", j.New(
		"operation", "generate", "prompt", "Frozen identity. Scene. Style.", "model_id", "krea", "filename", "generated.png", "alt", "Image",
		"pipeline", j.New("id", "krea2", "render", "render.py", "sources", j.New("render.py", "controlled")),
		"settings", j.New("model", "frozen-model", "adapters", []any{j.New("id", "recorded-adapter", "strength", .4)}),
		"parameters", j.New("prompt", "Scene", "identities", []any{j.New("subject", "Clara", "description", "Frozen identity.")}, "image_generation", j.New("parameters", j.New("prompt", "Scene"))))))
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *imageRenderFixture) render(t *testing.T) *j.Object {
	t.Helper()
	value, err := f.x.renderImage(t.Context(), f.job)
	if err != nil {
		t.Fatal(err)
	}
	return objectValue(value)
}

func TestNativeImageCancelledRecoveryObservesAcceptedProcessBeforePublication(t *testing.T) {
	f := newImageRenderFixture(t)
	actions := filepath.Join(f.x.handler.root, "users", "user-1", "actions")
	held := actions + "-held"
	render := f.run
	f.run = func(request *j.Object) (*j.Object, error) {
		result, err := render(request)
		if err == nil {
			err = os.Rename(actions, held)
		}
		return result, err
	}
	if _, err := f.x.renderImage(t.Context(), f.job); err == nil {
		t.Fatal("Missing job storage did not defer accepted image publication")
	}
	retained := len(f.physical)
	if err := f.x.acknowledgeProviders(t.Context(), f.job); err != nil || retained == 0 || len(f.physical) != retained {
		t.Fatal("Requeue acknowledged an accepted process before local repair", err, retained, len(f.physical))
	}
	if err := os.Rename(held, actions); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	result, err := f.x.renderImage(ctx, f.job)
	if err != nil || objectValue(result).Get("ok") != true || f.processes != 1 {
		t.Fatal("Cancellation discarded an accepted process result or repeated it", result, err, f.processes)
	}
	rows, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
	if err != nil || len(rows.([]media.VisibleRecord)) != 1 {
		t.Fatal("Accepted image was not published after repair", rows, err)
	}
	if err := f.x.acknowledgeProviders(t.Context(), f.job.Copy().Merge(j.New("status", "succeeded"))); err != nil || len(f.physical) != 0 {
		t.Fatal("Terminal media publication did not release its process receipts", err, len(f.physical))
	}
}

func TestNativeImageRenderPublishesOriginalInvocationAndFrozenMetadata(t *testing.T) {
	f := newImageRenderFixture(t)
	if _, err := f.x.handler.conversationState("mutation", j.New("command", "create", "directory", filepath.Join(f.x.handler.root, "users", "user-1", "chats"), "sessionId", "chat", "userId", "user-1", "name", "Original", "now", float64(1000))); err != nil {
		t.Fatal(err)
	}
	origin, err := f.x.jobCall("user-1", "create", j.New("name", "generate_image", "callId", "native-call", "args", j.New("prompt", "Scene"), "owner", j.New("userId", "user-1", "runId", "media-library:request", "sessionId", "chat", "workspace", f.x.handler.root), "resources", []any{}, "dependencies", []any{}))
	if err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("owner")).Set("runId", objectValue(origin).Get("id"))
	result := f.render(t)
	if result.Get("ok") != true || f.processes != 1 || f.displays != 1 {
		t.Fatal(string(j.Encode(result)), f.processes, f.displays)
	}
	value, err := f.x.handler.mediaRun(t.Context(), "user-1", "visible", nil)
	if err != nil {
		t.Fatal(err)
	}
	rows := value.([]media.VisibleRecord)
	if len(rows) != 1 {
		t.Fatal(rows)
	}
	p := objectValue(orderedMedia(rows[0].Record["provenance"]))
	hash, _ := mediaFingerprint(j.New("prompt", "Scene"))
	params := objectValue(p.Get("parameters"))
	if p.Get("invocation_id") != "media-library:request:native-call" || p.Get("request_sha256") != hash || p.Get("job_id") != objectValue(origin).Get("id") || p.Get("session_id") != "chat" || params.Get("seed") != float64(9) || objectValue(objectValue(params.Get("image_generation")).Get("parameters")).Get("seed") != float64(9) {
		t.Fatal("Lost original invocation or frozen generation metadata", string(j.Encode(p)))
	}
	weights := j.New("models/checkpoint", j.New("sha256", "qualified", "size", float64(100)))
	if !j.DeepEqual(params.Get("weights"), weights) || !j.DeepEqual(objectValue(objectValue(params.Get("image_generation")).Get("parameters")).Get("weights"), weights) {
		t.Fatal("Effective weights were lost from the saved regeneration snapshot", string(j.Encode(p)))
	}
	// Re-read canonical JSON rather than relying on the publication cache's
	// in-memory Go map type. Recovery must also work after Core replacement.
	checkpoint, records := f.x.handler.media.Checkpoint(), f.x.handler.media.RecordObservations()
	f.x.handler.media = media.NewOwner()
	f.x.handler.media.Observe(checkpoint)
	f.x.handler.media.ObserveRecords(records)
	second := f.render(t)
	if second.Get("ok") != true || objectValue(second.Get("data")).Get("asset_id") != objectValue(result.Get("data")).Get("asset_id") || f.processes != 1 || f.displays != 1 {
		t.Fatal("Saved publication was not reused", string(j.Encode(second)), f.processes, f.displays)
	}
}

func TestNativeImageRenderKeepsSavedMediaSuccessfulWhenPhoneIsOffline(t *testing.T) {
	f := newImageRenderFixture(t)
	f.displayError = "Offline"
	result := f.render(t)
	if result.Get("ok") != true || objectValue(objectValue(result.Get("data")).Get("display")).Get("ok") != false || !strings.Contains(stringValue(result.Get("text")), "Offline") || f.processes != 1 {
		t.Fatal(string(j.Encode(result)), f.processes)
	}
}

func TestNativeImageRenderRecoversAcceptedEditWithoutReadingOriginalSource(t *testing.T) {
	f := newImageRenderFixture(t)
	args := objectValue(f.job.Get("args"))
	args.Merge(j.New("operation", "edit", "input_path", "/removed-original.png"))
	directory := filepath.Join(f.x.handler.root, "users", "user-1", "image-renders", stringValue(f.job.Get("id")))
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("image-submission.json", j.New("started", "true", "input", j.New("input_path", "/retained-source.png")))); err != nil {
		t.Fatal(err)
	}
	original := f.run
	f.run = func(request *j.Object) (*j.Object, error) {
		data, err := os.ReadFile(filepath.Join(directory, "request.json"))
		if err != nil {
			return nil, err
		}
		value, err := j.Decode(data)
		if err != nil || objectValue(value).Get("input_path") != "/retained-source.png" {
			t.Fatal("Lost frozen edit source", string(data), err)
		}
		return original(request)
	}
	if result := f.render(t); result.Get("ok") != true || f.processes != 1 {
		t.Fatal(string(j.Encode(result)), f.processes)
	}
}

func TestNativeImageRenderPreservesDamagedAndMissingStartedExecution(t *testing.T) {
	for _, started := range []any{"damaged", true} {
		t.Run(string(j.Encode(started)), func(t *testing.T) {
			f := newImageRenderFixture(t)
			if _, err := f.x.jobCall("user-1", "saveCheckpoint", f.job.Get("id"), j.New("image-submission.json", j.New("started", started))); err != nil {
				t.Fatal(err)
			}
			result := f.render(t)
			if result.Get("ok") != false || objectValue(result.Get("data")).Get("outcomeUnknown") != true || f.processes != 0 {
				t.Fatal(string(j.Encode(result)), f.processes)
			}
		})
	}
}

func TestNativeImageRenderRejectsChangedSourceBeforeProviderDispatch(t *testing.T) {
	f := newImageRenderFixture(t)
	source := filepath.Join(t.TempDir(), "source.png")
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	if err := os.WriteFile(source, pixels, 0600); err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("args")).Merge(j.New("operation", "edit", "input_path", source, "source_sha256", "original-hash"))
	_, err := f.x.renderImage(t.Context(), f.job)
	if err == nil || !strings.Contains(err.Error(), "original source image has changed") || f.processes != 0 {
		t.Fatal(err, f.processes)
	}
}

func TestNativeImageRenderRejectsOversizedEditBeforeProviderDispatch(t *testing.T) {
	f := newImageRenderFixture(t)
	source := filepath.Join(t.TempDir(), "source.png")
	file, err := os.Create(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(33 * 1024 * 1024); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("args")).Merge(j.New("operation", "edit", "input_path", source))
	if _, err := f.x.renderImage(t.Context(), f.job); err == nil || !strings.Contains(err.Error(), "32 MiB") || f.processes != 0 {
		t.Fatal("Oversized source reached the provider", err, f.processes)
	}
}

func TestNativeImageRenderFreezesExactlyOneEditSourceAndSettings(t *testing.T) {
	f := newImageRenderFixture(t)
	source := filepath.Join(t.TempDir(), "source.png")
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	if err := os.WriteFile(source, pixels, 0600); err != nil {
		t.Fatal(err)
	}
	objectValue(f.job.Get("args")).Merge(j.New("operation", "edit", "input_path", source))
	original := f.run
	f.run = func(request *j.Object) (*j.Object, error) {
		data, err := os.ReadFile(filepath.Join(stringValue(request.Get("cwd")), "request.json"))
		if err != nil {
			return nil, err
		}
		value, err := j.Decode(data)
		settings := objectValue(value)
		frozen := stringValue(settings.Get("input_path"))
		if err != nil || frozen == "" || frozen == source || settings.Has("input_paths") || !j.DeepEqual(settings.Get("adapters"), objectValue(objectValue(f.job.Get("args")).Get("settings")).Get("adapters")) {
			t.Fatal("Edit lost its single frozen source or exact adapter settings", string(data), err)
		}
		copied, err := os.ReadFile(frozen)
		if err != nil || string(copied) != string(pixels) {
			t.Fatal("Frozen edit source differs from the observed original", err)
		}
		return original(request)
	}
	if result := f.render(t); result.Get("ok") != true || f.processes != 1 {
		t.Fatal(result, f.processes)
	}
}

func TestNativeImageRenderDoesNotDispatchFreshCancelledRequest(t *testing.T) {
	f := newImageRenderFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := f.x.renderImage(ctx, f.job); err == nil || f.processes != 0 {
		t.Fatal("Fresh cancelled image dispatched a provider", err, f.processes)
	}
}

func TestNativeImageRenderPreservesUncertainProviderReceipt(t *testing.T) {
	f := newImageRenderFixture(t)
	f.run = func(*j.Object) (*j.Object, error) {
		code := 3
		return wireObject(process.Result{ExitCode: &code, StderrBytes: []byte("Inspect existing job")}), nil
	}
	result := f.render(t)
	if result.Get("ok") != false || objectValue(result.Get("data")).Get("outcomeUnknown") != true || f.processes != 1 || f.displays != 0 {
		t.Fatal(string(j.Encode(result)), f.processes, f.displays)
	}
	_, err := f.x.handler.mediaRun(t.Context(), "user-1", "asset", media.Record{"id": f.job.Get("id")})
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestNativeImageRenderRepairsPublicationWithoutRepeatingCompletedPipeline(t *testing.T) {
	f := newImageRenderFixture(t)
	h := f.x.handler
	assets := filepath.Join(h.root, "users", "user-1", "assets")
	pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
	if _, err := h.media.Publish(assets, strings.NewReader(string(pixels)), media.Record{"id": "existing", "filename": "existing.png", "mimeType": "image/png"}, 1000); err != nil {
		t.Fatal(err)
	}
	original := f.run
	f.run = func(request *j.Object) (*j.Object, error) {
		result, err := original(request)
		if err == nil {
			err = os.Rename(assets, assets+".offline")
		}
		return result, err
	}
	_, err := f.x.renderImage(t.Context(), f.job)
	var unavailable *conversations.JobStorageError
	if !errors.As(err, &unavailable) || f.processes != 1 || f.displays != 0 {
		t.Fatal("Lost publication recovery or repeated provider", err, f.processes, f.displays)
	}
	checkpoint, err := f.x.jobCall("user-1", "readCheckpoint", f.job.Get("id"), "image-submission.json")
	if err != nil || objectValue(checkpoint).Get("result") == nil {
		t.Fatal("Provider result not durable before publication", checkpoint, err)
	}
	if err := os.Rename(assets+".offline", assets); err != nil {
		t.Fatal(err)
	}
	result := f.render(t)
	if result.Get("ok") != true || f.processes != 1 || f.displays != 1 {
		t.Fatal("Publication repair repeated generation", string(j.Encode(result)), f.processes, f.displays)
	}
}
