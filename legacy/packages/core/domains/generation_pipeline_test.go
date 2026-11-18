package domains

import (
	"encoding/base64"
	"io"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func nativeGenerationPipeline(t *testing.T) (*referencePipelineFixture, *imageRenderFixture) {
	t.Helper()
	f := nativeReferencePipeline(t)
	service := newImageRenderFixture(t)
	configureImageClient(t, f.h.root, service.upstream.URL)
	return f, service
}
func TestBundledImageAPIClientForwardsExplicitControlsAndEditingSource(t *testing.T) {
	f, service := nativeGenerationPipeline(t)
	for _, edit := range []bool{false, true} {
		inputs := j.New("prompt", "A ceramic vase", "orientation", "portrait", "presets", []any{})
		if edit {
			inputs = j.New("operation", "edit", "instruction", "Make the vase blue", "input_path", "best", "steps", 12)
		}
		_, run, output := f.runBook(t, "user-1", "generate-clara-image", j.New("inputs", inputs))
		decoded, err := j.Decode([]byte(output))
		result := objectValue(objectValue(decoded).Get("result"))
		if err != nil || run.Get("status") != "succeeded" || result.Get("ok") != true || len(values(result.Get("attachments"))) != 1 {
			t.Fatal(run, output, err)
		}
		asset := stringValue(objectValue(values(result.Get("attachments"))[0]).Get("assetId"))
		source, err := f.h.media.OpenSource(t.Context(), f.h.mediaScope("user-1"), asset)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(source.File)
		source.Close()
		pixels, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
		if err != nil || string(data) != string(pixels) {
			t.Fatal("API attachment changed", err)
		}
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.submits != 2 || len(service.uploads) != 1 {
		t.Fatal(service.submits, len(service.uploads))
	}
	for _, row := range service.rows {
		request := objectValue(row.Get("request"))
		if request.Get("prompt") == "A ceramic vase" {
			if request.Get("orientation") != "portrait" || !j.DeepEqual(request.Get("presets"), []any{}) || request.Has("settings") || request.Has("modelId") {
				t.Fatal("Clara resolved or lost omitted defaults", request)
			}
		} else if request.Get("prompt") != "Make the vase blue" || objectValue(request.Get("settings")).Get("steps") != float64(12) || len(values(request.Get("references"))) != 1 {
			t.Fatal(request)
		}
	}
}
func TestBundledImageAPIClientEnforcesMissingInputAndPermissionsBeforeSubmission(t *testing.T) {
	f, service := nativeGenerationPipeline(t)
	for _, input := range []*j.Object{j.New("prompt", ""), j.New("operation", "edit", "instruction", "Make the vase blue")} {
		_, run, _ := f.runBook(t, "user-1", "generate-clara-image", j.New("inputs", input))
		if run.Get("status") != "failed" {
			t.Fatal(run)
		}
	}
	settings := objectValue(f.h.setting("user-1", "load-device", nil).Get("result"))
	settings.Set("toolPermissions", j.New("profiles", j.New("playbooks", j.New("default", "allow", "tools", j.New("generate_image", "deny")))))
	if reply := f.h.setting("user-1", "save-device", settings); reply.Has("error") {
		t.Fatal(reply)
	}
	_, run, _ := f.runBook(t, "user-1", "generate-clara-image", j.New("inputs", j.New("prompt", "A ceramic vase")))
	if run.Get("status") != "failed" || !strings.Contains(stringValue(run.Get("error")), "denied") || service.submits != 0 {
		t.Fatal(run, service.submits)
	}
}
