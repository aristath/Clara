package domains

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"

	"strings"
	"testing"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeGenerationCatalogRunsObservedReadinessThroughExistingProcessOwner(t *testing.T) {
	for _, available := range []bool{true, false} {
		t.Run(map[bool]string{true: "ready", false: "missing-weights"}[available], func(t *testing.T) {
			f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Catalog submitted video work") })
			h := f.x.handler
			books := filepath.Join(h.appRoot, "data/playbooks")
			if err := os.Remove(books); err != nil {
				t.Fatal(err)
			}
			if err := os.CopyFS(books, os.DirFS(filepath.Join(contextApp(t), "data/playbooks"))); err != nil {
				t.Fatal(err)
			}
			f.run = func(request *j.Object) (*j.Object, error) {
				env := objectValue(request.Get("env"))
				if env.Get("OPERATION") != "describe" || !strings.Contains(stringValue(env.Get("IMAGE_MODELS")), `"krea"`) || request.Get("timeoutMs") != float64(4000) {
					t.Error("Readiness request lost frozen models or deadline", string(j.Encode(request)))
				}
				code := 0
				result := process.Result{ExitCode: &code, StdoutBytes: []byte(`{"krea":true}`)}
				if !available {
					code = 1
					result.StderrBytes = []byte("Missing weights")
				}
				return wireObject(result), nil
			}

			response := httptest.NewRecorder()
			if !h.Serve(response, httptest.NewRequest("GET", "/api/media-generations?catalog=1", nil).WithContext(t.Context()), "user-1", false) || response.Code != 200 || f.processes != 1 || f.displays != 0 || len(f.physical) != 0 {
				t.Fatal("Catalog bypassed native readiness or leaked its completed receipt", response.Code, response.Body.String(), f.processes, f.displays, len(f.physical))
			}
			value, err := j.Decode(response.Body.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			catalog := objectValue(value)
			if len(values(catalog.Get("models"))) != 8 {
				t.Fatal("Missing healthy generation models", len(values(catalog.Get("models"))))
			}
			image := objectValue(values(catalog.Get("models"))[0])
			if available && image.Get("available") != true || !available && image.Get("available") != nil {
				t.Fatal("Readiness became an authoritative wrong availability", string(j.Encode(image)))
			}
			if !available && !strings.Contains(string(j.Encode(catalog.Get("warnings"))), "Missing weights") {
				t.Fatal("Missing readiness repair warning", string(j.Encode(catalog)))
			}
		})
	}
}

func TestNativeImageAvailabilityIsolatesBrokenPipelineAndKeepsOthers(t *testing.T) {
	f := newVideoRenderFixture(t, func(http.ResponseWriter, *http.Request) { t.Error("Image readiness submitted video work") })
	h := f.x.handler
	books := filepath.Join(h.appRoot, "data/playbooks")
	if err := os.Remove(books); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(books, os.DirFS(filepath.Join(contextApp(t), "data/playbooks"))); err != nil {
		t.Fatal(err)
	}
	catalog, err := h.imageRecipe()
	if err != nil {
		t.Fatal(err)
	}
	pipelines := objectValue(catalog.Get("pipelines"))
	broken := objectValue(pipelines.Get("krea2"))
	broken.Set("describe", "bad.sh")
	pipelines.Set("healthy", broken.Copy().Merge(j.New("describe", "ready.sh")))
	f.run = func(request *j.Object) (*j.Object, error) {
		code := 0
		result := process.Result{ExitCode: &code, StdoutBytes: []byte(`{"other":true}`)}
		if f.processes == 1 {
			code = 1
			result.StderrBytes = []byte("Broken readiness script")
		}
		return wireObject(result), nil
	}
	ready, err := f.x.imageAvailability(t.Context(), "user-1", j.New("callId", "isolate-readiness"), catalog)
	if err != nil || !j.DeepEqual(ready, j.New("other", true)) || f.processes != 2 || len(f.physical) != 0 {
		t.Fatal("One failed pipeline hid healthy readiness", ready, err, f.processes, len(f.physical))
	}
	warnings := values(catalog.Get("warnings"))
	if len(warnings) != 1 || !strings.Contains(stringValue(warnings[0]), "krea2 availability could not be checked: Broken readiness script") {
		t.Fatal(warnings)
	}
}
