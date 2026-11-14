package domains

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"net/http"
	"net/http/httptest"
	"testing"
)

func controlledImageCapabilities() *j.Object {
	return j.New("defaultModel", "fixture", "models", []any{j.New("id", "fixture", "name", "Fixture", "available", true, "defaults", j.New("width", 1024), "defaultPresets", []any{}, "presets", []any{j.New("id", "watercolor", "name", "Soft watercolor style", "kind", "style")}, "fields", []any{j.New("key", "width", "label", "Width", "type", "integer", "min", 64, "max", 4096, "step", 32)}, "references", j.New("images", 1, "total", 1))}, "warnings", []any{})
}
func contextImageService(t *testing.T, root string) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/capabilities" || r.Header.Get("Authorization") != "Bearer controlled-token" {
			t.Errorf("Unexpected image capability request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(j.Encode(controlledImageCapabilities()))
	}))
	t.Cleanup(server.Close)
	configureImageClient(t, root, server.URL)
}
func TestGenerationCatalogUsesAppControlsAndKeepsVideoDuringImageOutage(t *testing.T) {
	f := newVideoRenderFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" || r.Method != "GET" {
			t.Errorf("Catalog submitted work: %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"models":{"minimax-h3":{"ready":true},"wan-remix":{"ready":true}}}`))
	})
	h := f.x.handler
	contextImageService(t, h.root)
	catalog, err := h.generationCatalog(t.Context(), "user-1", j.New())
	if err != nil || len(values(catalog.Get("models"))) != 3 || f.submits != 0 {
		t.Fatal(catalog, err, f.submits)
	}
	image := objectValue(values(catalog.Get("models"))[0])
	if image.Get("id") != "fixture" || image.Get("available") != true || objectValue(values(image.Get("fields"))[0]).Get("key") != "width" {
		t.Fatal(image)
	}
	configureImageClient(t, h.root, "http://127.0.0.1:1")
	catalog, err = h.generationCatalog(t.Context(), "user-1", j.New())
	if err != nil || len(values(catalog.Get("models"))) != 2 || len(values(catalog.Get("warnings"))) == 0 || f.submits != 0 {
		t.Fatal("Image outage disabled video or started a renderer", catalog, err)
	}
	// Describing native tools must not depend on an available image service.
	definition, err := toolInvocationResult(h.toolRegistry(j.New("op", "definition", "name", "generate_image", "user", "user-1")))
	if err != nil || toolProperties(objectValue(definition)).Get("prompt") == nil {
		t.Fatal(definition, err)
	}
}
