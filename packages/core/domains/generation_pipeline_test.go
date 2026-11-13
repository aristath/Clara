package domains

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The bundled orchestrator, native helpers, queues and media publication are
// real. This inert physical renderer records requests and writes one PNG.
func nativeGenerationPipeline(t *testing.T) (*referencePipelineFixture, func() []*j.Object) {
	t.Helper()
	f := nativeReferencePipeline(t)
	requests := filepath.Join(f.h.root, "render-requests.jsonl")
	script := fmt.Sprintf(`import base64,json,os,sys
if os.environ.get("OPERATION")=="describe":
 print(json.dumps({key:True for key in json.loads(os.environ["IMAGE_MODELS"])}))
else:
 request=json.load(open(os.environ["IMAGE_REQUEST_FILE"]))
 with open(%q,"a") as record:record.write(json.dumps(request)+"\n")
 with open("output.png","wb") as output:output.write(base64.b64decode(%q))
 print(json.dumps({"path":"output.png","mimeType":"image/png","job_id":"controlled-image","parameters":{"seed":42}}))
`, requests, imageRenderPixels)
	if err := os.WriteFile(filepath.Join(f.h.root, "playbooks/generate-clara-image/krea2.py"), []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	return f, func() []*j.Object {
		t.Helper()
		data, err := os.ReadFile(requests)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			t.Fatal(err)
		}
		rows := []*j.Object{}
		for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
			value, err := j.Decode([]byte(line))
			if err != nil {
				t.Fatal(err)
			}
			rows = append(rows, objectValue(value))
		}
		return rows
	}
}

func requirePipelineFields(t *testing.T, actual, expected *j.Object) {
	t.Helper()
	for _, key := range expected.Keys() {
		if !j.DeepEqual(actual.Get(key), expected.Get(key)) {
			t.Fatalf("Pipeline field %s changed: got %s want %s", key, j.Encode(actual.Get(key)), j.Encode(expected.Get(key)))
		}
	}
}

func TestBundledImagePipelineKeepsDefaultsEditsAndNativeToolHelpers(t *testing.T) {
	t.Parallel()
	f, requests := nativeGenerationPipeline(t)
	cases := []struct {
		name        string
		input, want *j.Object
	}{
		{"defaults", j.New("prompt", "Clara reading by a window"), j.New("prompt", "Clara reading by a window\n\nArt Deco watercolor style", "model", "krea2_moody_v3_fp8.safetensors", "steps", float64(8))},
		{"unstyled", j.New("prompt", "A teapot", "model", "krea-2-turbo-original-fp8", "adapters", []any{}, "seed", 0), j.New("prompt", "A teapot", "model", "krea2_turbo_fp8_scaled.safetensors", "adapters", []any{}, "seed", float64(0))},
		{"ordered", j.New("prompt", "A boat", "width", 768, "height", 768, "steps", 12, "guidance", 2.5, "adapters", []any{j.New("id", "retroanime", "strength", .7), j.New("id", "darkbrush", "strength", .3)}), j.New("prompt", "A boat\n\nPurple retro anime style\n\nmonochrome ink wash style", "width", float64(768), "height", float64(768), "steps", float64(12), "guidance", 2.5)},
		{"edit", j.New("operation", "edit", "input_path", "best", "instruction", "Change the blouse to blue.", "adapters", []any{j.New("id", "retroanime", "strength", .7)}, "reid_strength", .8, "seed", 0), j.New("prompt", "Change the blouse to blue.\n\nPurple retro anime style", "reid_strength", .8, "seed", float64(0))},
	}
	for _, row := range cases {
		t.Run(row.name, func(t *testing.T) {
			before := len(requests())
			id, run, output := f.runBook(t, "user-1", "generate-clara-image", j.New("inputs", row.input))
			value, err := j.Decode([]byte(output))
			result := objectValue(objectValue(value).Get("result"))
			if err != nil || run.Get("status") != "succeeded" || result.Get("ok") != true || len(values(result.Get("attachments"))) != 1 || objectValue(result.Get("data")).Get("asset_id") == nil {
				t.Fatal("Bundled image did not publish one attachment", err, string(j.Encode(run)), output)
			}
			renders := requests()
			if len(renders) != before+1 {
				t.Fatal("Bundled image repeated or skipped its physical render", before, len(renders))
			}
			actual := renders[len(renders)-1]
			requirePipelineFields(t, actual, row.want)
			if row.name == "edit" && !strings.HasSuffix(stringValue(actual.Get("input_path")), "/source.png") {
				t.Fatal("Edit did not freeze its single source", string(j.Encode(actual)))
			}
			if _, err := os.Stat(filepath.Join(f.h.root, "playbooks/artifacts/generate-clara-image", id)); !os.IsNotExist(err) {
				t.Fatal("Successful bundled image left its run workspace", err)
			}
			assetID := objectValue(values(result.Get("attachments"))[0]).Get("assetId")
			path, err := f.h.mediaRun(t.Context(), "user-1", "asset-path", map[string]any{"id": assetID})
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(stringValue(path))
			expected, _ := base64.StdEncoding.DecodeString(imageRenderPixels)
			if err != nil || string(data) != string(expected) {
				t.Fatal("Bundled image published different bytes", err)
			}
		})
	}
	for _, helper := range []string{"tool", "toolResult", "durable"} {
		t.Run(helper, func(t *testing.T) {
			directory := filepath.Join(f.h.root, "playbooks", "native-image-"+strings.ToLower(helper))
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(j.New("name", "Native image helper", "runAs", "caller")), 0600); err != nil {
				t.Fatal(err)
			}
			method, options := helper, "{}"
			if helper == "durable" {
				method, options = "toolResult", "{durable:true}"
			}
			source := fmt.Sprintf(`await finish(await %s("generate_image",{prompt:"A nested teapot"},%s));`, method, options)
			if err := os.WriteFile(filepath.Join(directory, "playbook.js"), []byte(source), 0600); err != nil {
				t.Fatal(err)
			}
			before := len(requests())
			id, run, output := f.runBook(t, "user-1", "native-image-"+strings.ToLower(helper), j.New("inputs", j.New()))
			if run.Get("status") != "succeeded" || len(requests()) != before+1 || !strings.Contains(output, "image") {
				t.Fatal("Native image helper lost or repeated its nested result", string(j.Encode(run)), output)
			}
			events, err := f.provider.runtime.Read("listPlaybookRunEvents", id)
			child := false
			for _, row := range values(events) {
				child = child || objectValue(row).Get("eventType") == "child_run" && objectValue(objectValue(row).Get("payload")).Get("playbookId") == "generate-clara-image"
			}
			if err != nil || !child {
				t.Fatal("Nested image lost its canonical child link", err, string(j.Encode(events)))
			}
		})
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.requests) != 0 {
		t.Fatal("Image generation unexpectedly selected identity or appearance references")
	}
}

func TestBundledImagePipelineRejectsInvalidOrDeniedInputWithoutRendering(t *testing.T) {
	t.Parallel()
	f, requests := nativeGenerationPipeline(t)
	for _, input := range []*j.Object{
		j.New("prompt", ""), j.New("prompt", "Scene", "seed", -2), j.New("prompt", "Scene", "width", 1000),
		j.New("operation", "edit", "instruction", "Change blouse"),
	} {
		_, run, _ := f.runBook(t, "user-1", "generate-clara-image", j.New("inputs", input))
		if run.Get("status") != "failed" || len(requests()) != 0 {
			t.Fatal("Invalid image input reached a physical renderer", string(j.Encode(run)))
		}
	}
	settings := objectValue(f.h.setting("user-1", "load-device", nil).Get("result"))
	settings.Set("toolPermissions", j.New("profiles", j.New("playbooks", j.New("default", "allow", "tools", j.New("generate_image", "deny")))))
	if reply := f.h.setting("user-1", "save-device", settings); reply.Has("error") {
		t.Fatal(string(j.Encode(reply)))
	}
	_, run, _ := f.runBook(t, "user-1", "generate-clara-image", j.New("inputs", j.New("prompt", "Denied scene")))
	if run.Get("status") != "failed" || !strings.Contains(stringValue(run.Get("error")), "denied") || len(requests()) != 0 {
		t.Fatal("Denied generation reached the physical renderer", string(j.Encode(run)))
	}
}
