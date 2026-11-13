package domains

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestGenerationHTTPAdmitsOriginalPipelineOnceAndRegeneratesFrozenInputs(t *testing.T) {
	f, requests := nativeGenerationPipeline(t)
	f.h.appRoot = editableContextApp(t)
	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/health" {
			t.Error("catalog submitted uncontrolled video", r.Method, r.URL.Path)
		}
		jsonResponse(w, 200, j.New("models", j.New("wan-remix", j.New("ready", false), "minimax-h3", j.New("ready", true, "samplers", []any{"controlled-sampler"}))))
	}))
	defer health.Close()
	if err := os.WriteFile(filepath.Join(f.h.appRoot, "data/runtime.json"), j.Encode(j.New("services", j.New("videoBaseUrl", health.URL))), 0600); err != nil {
		t.Fatal(err)
	}
	gate, ready := filepath.Join(f.h.root, "release-render"), filepath.Join(f.h.root, "render-started")
	path := filepath.Join(f.h.root, "playbooks/generate-clara-image/krea2.py")
	script, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	blocked := fmt.Sprintf("else:\n import time\n open(%q,'w').write('ready')\n while not os.path.exists(%q):time.sleep(.01)\n request=", ready, gate)
	if err := os.WriteFile(path, []byte(strings.Replace(string(script), "else:\n request=", blocked, 1)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.WriteFile(gate, []byte("continue"), 0600) })
	call := func(method, path string, input *j.Object, user string) (*httptest.ResponseRecorder, *j.Object) {
		t.Helper()
		body := ""
		if input != nil {
			body = string(j.Encode(input))
		}
		w := httptest.NewRecorder()
		if !f.h.Serve(w, httptest.NewRequest(method, path, strings.NewReader(body)), user, false) {
			t.Fatal("generation escaped native owner", path)
		}
		value, _ := j.Decode(w.Body.Bytes())
		return w, objectValue(value)
	}
	w, catalog := call("GET", "/api/media-generations?catalog=1", nil, "user-1")
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || len(values(catalog.Get("models"))) == 0 {
		t.Fatal(w.Code, w.Body.String())
	}
	model := stringValue(objectValue(catalog.Get("defaults")).Get("image"))
	request := j.New("requestId", "00000000-0000-0000-0000-000000000031", "kind", "image", "model", model, "prompt", "Public scene", "parameters", j.New("width", "512"))
	w, created := call("POST", "/api/media-generations", request, "user-1")
	id := stringValue(created.Get("id"))
	if w.Code != 202 || id == "" || created.Get("status") != "queued" {
		t.Fatal("canonical creation not admitted", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("original generation did not reach controlled renderer", requests())
		}
		time.Sleep(time.Millisecond)
	}
	w, replay := call("POST", "/api/media-generations", request, "user-1")
	if w.Code != 202 || replay.Get("id") != id || replay.Get("status") != "running" {
		t.Fatal("lost HTTP reply repeated or lost original admission", w.Code, w.Body.String())
	}
	for _, method := range []string{"GET", "DELETE"} {
		if w, _ := call(method, "/api/media-generations/"+id, nil, "user-2"); w.Code != 404 {
			t.Fatal("foreign profile accessed canonical generation", method, w.Code, w.Body.String())
		}
	}
	if err := os.WriteFile(gate, []byte("continue"), 0600); err != nil {
		t.Fatal(err)
	}
	await := func(id string) *j.Object {
		t.Helper()
		deadline := time.Now().Add(8 * time.Second)
		for {
			w, view := call("GET", "/api/media-generations/"+id, nil, "user-1")
			if w.Code != 200 {
				t.Fatal(w.Code, w.Body.String())
			}
			status := stringValue(view.Get("status"))
			if containsString([]string{"succeeded", "failed", "cancelled"}, status) {
				return view
			}
			if time.Now().After(deadline) {
				t.Fatal("generation did not settle", w.Body.String())
			}
			time.Sleep(time.Millisecond)
		}
	}
	saved := await(id)
	if saved.Get("status") != "succeeded" || len(values(saved.Get("assetIds"))) != 1 || len(requests()) != 1 {
		t.Fatal("original generation lost or repeated output", string(j.Encode(saved)), len(requests()))
	}
	asset := stringValue(values(saved.Get("assetIds"))[0])
	w, regenerated := call("POST", "/api/media/"+asset+"/regenerate", j.New("requestId", "00000000-0000-0000-0000-000000000032"), "user-1")
	if w.Code != 202 || regenerated.Get("model") != model || regenerated.Get("prompt") != "Public scene" {
		t.Fatal("regeneration lost original inputs", w.Code, w.Body.String())
	}
	if result := await(stringValue(regenerated.Get("id"))); result.Get("status") != "succeeded" || len(requests()) != 2 {
		t.Fatal("frozen regeneration failed", string(j.Encode(result)), len(requests()))
	}
	for _, render := range requests() {
		if render.Get("width") != float64(512) || !strings.HasPrefix(stringValue(render.Get("prompt")), "Public scene") {
			t.Fatal("normalized original input changed", string(j.Encode(render)))
		}
	}
	before := len(requests())
	invalid := request.Copy().Merge(j.New("requestId", "00000000-0000-0000-0000-000000000033", "parameters", j.New("width", 99)))
	if w, _ := call("POST", "/api/media-generations", invalid, "user-1"); w.Code != 400 || len(requests()) != before {
		t.Fatal("invalid geometry entered renderer", w.Code, w.Body.String())
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(ready); err != nil {
		t.Fatal(err)
	}
	stopRequest := request.Copy().Merge(j.New("requestId", "00000000-0000-0000-0000-000000000034", "prompt", "Stop this scene"))
	w, stopping := call("POST", "/api/media-generations", stopRequest, "user-1")
	if w.Code != 202 {
		t.Fatal(w.Code, w.Body.String())
	}
	deadline = time.Now().Add(8 * time.Second)
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("stoppable renderer did not start")
		}
		time.Sleep(time.Millisecond)
	}
	stopID := stringValue(stopping.Get("id"))
	if w, stopped := call("DELETE", "/api/media-generations/"+stopID, nil, "user-1"); w.Code != 200 || stopped.Get("id") != stopID {
		t.Fatal("stop lost original generation", w.Code, w.Body.String())
	}
	if result := await(stopID); result.Get("status") != "cancelled" || len(requests()) != 2 {
		t.Fatal("stop rendered another output or lost cancellation", string(j.Encode(result)), len(requests()))
	}

}
