package domains

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestGenerationHTTPAdmitsOnceAndUsesRecordedAppVariation(t *testing.T) {
	f, service := nativeGenerationPipeline(t)
	call := func(method, path string, input *j.Object, user string) (*httptest.ResponseRecorder, *j.Object) {
		t.Helper()
		body := ""
		if input != nil {
			body = string(j.Encode(input))
		}
		w := httptest.NewRecorder()
		if !f.h.Serve(w, httptest.NewRequest(method, path, strings.NewReader(body)), user, false) {
			t.Fatal("Native generation route missing", path)
		}
		value, _ := j.Decode(w.Body.Bytes())
		return w, objectValue(value)
	}
	// The image app supplies its capabilities directly. Video availability is
	// independent, so its configured endpoint can be absent in this image check.
	request := j.New("requestId", "00000000-0000-0000-0000-000000000031", "kind", "image", "model", "fixture", "prompt", "A ceramic vase", "parameters", j.New("width", "512"))
	service.mu.Lock()
	service.status = "running"
	service.mu.Unlock()
	w, created := call("POST", "/api/media-generations", request, "user-1")
	if w.Code != 202 || created.Get("id") == nil {
		t.Fatal(w.Code, w.Body.String())
	}
	id := stringValue(created.Get("id"))
	deadline := time.Now().Add(5 * time.Second)
	for {
		service.mu.Lock()
		accepted := service.submits == 1
		service.mu.Unlock()
		if accepted {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("Image API admission did not arrive")
		}
		time.Sleep(time.Millisecond)
	}
	w, replay := call("POST", "/api/media-generations", request, "user-1")
	if w.Code != 202 || replay.Get("id") != id {
		t.Fatal(w.Code, w.Body.String())
	}
	if w, _ := call("GET", "/api/media-generations/"+id, nil, "other-profile"); w.Code != 404 {
		t.Fatal("Other profile read the generation", w.Code)
	}
	service.setStatus("succeeded")
	await := func(id string) *j.Object {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for {
			w, row := call("GET", "/api/media-generations/"+id, nil, "user-1")
			if w.Code != 200 {
				t.Fatal(w.Code, w.Body.String())
			}
			if row.Get("status") == "succeeded" {
				return row
			}
			if row.Get("status") == "failed" || time.Now().After(deadline) {
				t.Fatal("Generation did not settle", row)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	saved := await(id)
	if len(values(saved.Get("assetIds"))) != 1 {
		t.Fatal(saved)
	}
	service.mu.Lock()
	service.status = "succeeded"
	service.mu.Unlock()
	asset := stringValue(values(saved.Get("assetIds"))[0])
	w, repeated := call("POST", "/api/media/"+asset+"/regenerate", j.New("requestId", "00000000-0000-0000-0000-000000000032"), "user-1")
	if w.Code != 202 {
		t.Fatal(w.Code, w.Body.String())
	}
	await(stringValue(repeated.Get("id")))
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.submits != 2 {
		t.Fatal("Regeneration repeated acceptance", service.submits)
	}
}
