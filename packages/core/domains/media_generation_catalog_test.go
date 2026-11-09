package domains

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestGenerationCatalogMatchesIndependentTypeScriptPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/generation-catalog-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	fixture := objectValue(value)
	if fixture.Get("predecessor") != "67874fb5a9507f6520112388a827fd5149c5c8c7" || fixture.Get("node") != "v24.22.2" || len(values(fixture.Get("cases"))) != 8 {
		t.Fatal("Changed combined catalog capture provenance")
	}
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	defer h.Close()
	definition, err := toolInvocationResult(h.toolRegistry(j.New("op", "definition", "name", "generate_video", "user", "user-1")))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range values(fixture.Get("cases")) {
		row := objectValue(entry)
		t.Run(stringValue(row.Get("name")), func(t *testing.T) {
			image := objectValue(j.Clone(row.Get("image")))
			if row.Get("healthError") == true {
				image.Set("warnings", append(values(image.Get("warnings")), "Video service availability could not be checked."))
			}
			if row.Get("availabilityError") == true {
				image.Set("warnings", append(values(image.Get("warnings")), "Image pipeline availability could not be checked."))
			}
			actual := generationCatalog(image, objectValue(j.Clone(row.Get("video"))), toolProperties(objectValue(definition)), objectValue(row.Get("health")), objectValue(row.Get("availability")), row.Get("healthError") != true)
			if !reflect.DeepEqual(plainMedia(actual), plainMedia(row.Get("result"))) {
				t.Fatalf("native %s\npredecessor %s", j.Encode(actual), j.Encode(row.Get("result")))
			}
		})
	}
}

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
