package domains

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

// A local v3 provider replaces the physical backend. The bundled scripts,
// starting-image child, native helpers, submission and publication remain real.
func TestBundledVideoPipelineKeepsStartingFramesStyleAndNumericInputs(t *testing.T) {
	t.Parallel()
	f, imageService := nativeGenerationPipeline(t)
	imageService.resolvedAdapters = []any{j.New("id", "ink", "kind", "style", "strength", 1, "filename", "ink.safetensors", "triggers", []any{"Recorded ink style"})}
	imageCount := func() int { imageService.mu.Lock(); defer imageService.mu.Unlock(); return imageService.submits }
	var mu sync.Mutex
	model := "minimax-h3"
	requests := []*j.Object{}
	jobs := map[string]*j.Object{}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == "GET" && r.URL.Path == "/health":
			health := videoTestHealth()
			if model == "wan-remix" {
				health.Set("models", j.New("wan-remix", j.New("model", "wan-remix", "encoder", "wan_remix_umt5_bf16_comfy.safetensors")))
			}
			jsonResponse(w, 200, health)
		case r.Method == "POST" && r.URL.Path == "/jobs":
			input, err := body(r)
			id := stringValue(input.Get("id"))
			if err != nil || id == "" || jobs[id] != nil {
				t.Error("Invalid or repeated bundled video submission", err, string(j.Encode(input)))
				http.Error(w, "duplicate or invalid request", 409)
				return
			}
			requests = append(requests, objectValue(j.Clone(input)))
			directory := filepath.Join(f.h.root, "controlled-video", id)
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Error(err)
				http.Error(w, "fixture storage unavailable", 500)
				return
			}
			pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
			for name, data := range map[string][]byte{"video.mp4": []byte("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"), "preview.png": pixels} {
				if err := os.WriteFile(filepath.Join(directory, name), data, 0600); err != nil {
					t.Error(err)
					http.Error(w, "fixture publication unavailable", 500)
					return
				}
			}
			jobs[id] = j.New("id", id, "status", "succeeded", "result", j.New("video_path", filepath.Join(directory, "video.mp4"), "thumbnail_path", filepath.Join(directory, "preview.png"), "width", input.Get("width"), "height", input.Get("height"), "fps", input.Get("fps"), "frames", input.Get("frames"), "duration_seconds", input.Get("duration_seconds"), "seed", input.Get("seed")))
			jsonResponse(w, 202, j.New("id", id, "status", "running"))
		case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/jobs/"):
			if job := jobs[strings.TrimPrefix(r.URL.Path, "/jobs/")]; job != nil {
				jsonResponse(w, 200, job)
			} else {
				jsonResponse(w, 404, j.New())
			}
		default:
			t.Error("Unexpected bundled video provider request", r.Method, r.URL.Path)
			jsonResponse(w, 500, j.New("error", "Unexpected fixture request"))
		}
	}))
	t.Cleanup(provider.Close)
	config, err := f.h.mediaRuntime()
	if err != nil {
		t.Fatal(err)
	}
	app := t.TempDir()
	data := filepath.Join(app, "data")
	if err := os.Mkdir(data, 0700); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(f.h.appRoot, "data"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != "runtime.json" {
			if err := os.Symlink(filepath.Join(f.h.appRoot, "data", entry.Name()), filepath.Join(data, entry.Name())); err != nil {
				t.Fatal(err)
			}
		}
	}
	objectValue(config.Get("services")).Merge(j.New("videoBaseUrl", provider.URL, "inferenceGpuReleaseUrl", ""))
	if err := os.WriteFile(filepath.Join(data, "runtime.json"), j.Encode(config), 0600); err != nil {
		t.Fatal(err)
	}
	f.h.appRoot = app
	if _, err := f.h.media.Run(media.Record{"op": "update", "directory": filepath.Join(f.h.root, "users/user-1/assets"), "id": "fourth", "patch": media.Record{"provenance": media.Record{"tool": "edit_image", "parameters": media.Record{"style": media.Record{"id": "retroanime", "trigger": "Saved woodland style", "strength": .7}}}}}); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		name, model string
		input, want *j.Object
		images      int
	}{
		{"minimax", "minimax-h3", j.New("prompt", "Clara waves", "model", "minimax-h3", "duration_seconds", "6", "width", "768", "height", 768, "include_audio", false, "steps", 8, "guidance", 1.5, "seed", "42", "sampler", "euler", "scheduler", "simple", "negative_prompt", "blurry", "reference_image_size", "max", "reference_images", []any{"best", "second"}), j.New("prompt", "Clara waves", "duration_seconds", float64(6), "width", float64(768), "height", float64(768), "include_audio", false, "steps", float64(8), "guidance", 1.5, "seed", float64(42), "sampler", "euler", "scheduler", "simple", "negative_prompt", "blurry", "reference_image_size", "max"), 0},
		{"starting-image", "wan-remix", j.New("prompt", "She waves", "start_frame_prompt", "Standing by a window", "start_frame_options", j.New("adapters", []any{j.New("id", "retroanime"), j.New("id", "darkbrush", "strength", .3)}), "frames", 17, "fps", 12), j.New("prompt", "She waves\n\nRecorded ink style", "frames", float64(17), "fps", float64(12), "duration_seconds", float64(17)/12), 1},
		{"saved-style", "wan-remix", j.New("prompt", "Saved woodland style\nShe walks.\n\nSaved woodland style", "start_frame", "fourth"), j.New("prompt", "She walks.\n\nSaved woodland style"), 0},
		{"existing-endpoints", "wan-remix", j.New("prompt", "A boat drifts", "start_frame", "best", "end_frame", "second", "frames", 17, "fps", 12, "steps", 7, "switch_step", 3, "guidance_high", 2, "shift_low", 6, "sampler_low", "heun", "tiled_vae", false), j.New("prompt", "A boat drifts", "steps", float64(7), "switch_step", float64(3), "guidance_high", float64(2), "shift_low", float64(6), "sampler_low", "heun", "tiled_vae", false), 0},
	} {
		t.Run(row.name, func(t *testing.T) {
			mu.Lock()
			model = row.model
			before := len(requests)
			mu.Unlock()
			imageBefore := imageCount()
			id, run, output := f.runBook(t, "user-1", "generate-clara-video", j.New("inputs", row.input))
			decoded, err := j.Decode([]byte(output))
			result := objectValue(objectValue(decoded).Get("result"))
			if err != nil || run.Get("status") != "succeeded" || result.Get("ok") != true || len(values(result.Get("attachments"))) != 1 || imageCount() != imageBefore+row.images {
				t.Fatal("Bundled video lost its saved result or repeated starting-image work", err, string(j.Encode(run)), output, imageCount()-imageBefore)
			}
			mu.Lock()
			renders := append([]*j.Object{}, requests...)
			mu.Unlock()
			if len(renders) != before+1 {
				t.Fatal("Bundled video repeated its provider submission", before, len(renders))
			}
			actual := renders[len(renders)-1]
			requireVideoFields(t, actual, row.want)
			if row.name == "minimax" {
				refs := values(actual.Get("reference_images"))
				if len(refs) != 2 || objectValue(refs[0]).Get("mime") != "image/png" || objectValue(refs[0]).Get("base64") == objectValue(refs[1]).Get("base64") {
					t.Fatal("MiniMax lost ordered distinct reference bytes", string(j.Encode(actual)))
				}
			} else if objectValue(actual.Get("start_frame")).Get("mime") != "image/png" {
				t.Fatal("WAN lost its starting image", string(j.Encode(actual)))
			}
			if row.name == "existing-endpoints" && objectValue(actual.Get("end_frame")).Get("mime") != "image/png" {
				t.Fatal("WAN lost its ending image", string(j.Encode(actual)))
			}
			if _, err := os.Stat(filepath.Join(f.h.root, "playbooks/artifacts/generate-clara-video", id)); !os.IsNotExist(err) {
				t.Fatal("Successful video kept its run workspace", err)
			}
			assetID := stringValue(objectValue(result.Get("data")).Get("asset_id"))
			asset, err := f.h.media.Run(media.Record{"op": "get", "directory": filepath.Join(f.h.root, "users/user-1/assets"), "id": assetID})
			if err != nil || objectValue(orderedMedia(asset)).Get("mimeType") != "video/mp4" {
				t.Fatal("Bundled video did not publish its native media record", err, fmt.Sprint(asset))
			}
		})
	}
	// A saved helper result remains authoritative after source metadata changes.
	// This is the existing checkpoint format still read by the current runtime.
	id := "cached-video-source"
	directory := filepath.Join(f.h.root, "playbooks/artifacts/generate-clara-video/.work")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	name, err := f.h.playbookInterpret("checkpoint-name", id, "orchestrator", "")
	if err != nil {
		t.Fatal(err)
	}
	saved := j.New("asset_id", "fourth", "tool", "generate_image", "style", j.New("id", "paint", "trigger", "Saved old paint", "strength", .7))
	if err := os.WriteFile(filepath.Join(directory, stringValue(name)), j.Encode(j.New("call:1", string(j.Encode(saved)))), 0600); err != nil {
		t.Fatal(err)
	}
	before := imageCount()
	accepted, err := f.h.callPlaybookApplication(t.Context(), "user-1", "start", j.New("playbookId", "generate-clara-video", "runId", id, "triggeringUserId", "user-1", "body", j.New("inputs", j.New("prompt", "Motion", "start_frame", "fourth"))))
	if err != nil || accepted.Get("playbookRunId") != id {
		t.Fatal("Cached video admission failed", err, string(j.Encode(accepted)))
	}
	if work := waitManualWork(t, f.provider, id); work.Get("status") != "done" {
		t.Fatal("Cached video did not complete", string(j.Encode(work)))
	}
	waitNativePipelineRelease(t, f.provider)
	mu.Lock()
	last := requests[len(requests)-1]
	mu.Unlock()
	if last.Get("prompt") != "Motion\n\nSaved old paint" || imageCount() != before {
		t.Fatal("Video replaced its cached style or repeated starting-image work", string(j.Encode(last)), imageCount()-before)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.requests) != 0 {
		t.Fatal("Video unexpectedly invoked an identity or appearance selector")
	}
}

func requireVideoFields(t *testing.T, actual, expected *j.Object) {
	t.Helper()
	for _, key := range expected.Keys() {
		if !j.DeepEqual(actual.Get(key), expected.Get(key)) {
			t.Fatalf("Video field %s differs: got %s want %s", key, j.Encode(actual.Get(key)), j.Encode(expected.Get(key)))
		}
	}
}
