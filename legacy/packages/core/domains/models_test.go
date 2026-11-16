package domains

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestModelEditorsUseConfiguredNativeProviderAndRetainStoredTemplateOnFailure(t *testing.T) {
	var tokenizations atomic.Int32
	var reject atomic.Bool
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer synthetic" {
			t.Error("configured credential not used")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/models":
			_, _ = w.Write([]byte(`[{"id":"model/one","name":" One ","weights_format":"safetensors"},{"id":"other","weights_format":"gguf"}]`))
		case "/api/aliases":
			_, _ = w.Write([]byte(`[{"alias":"fast","target":"model/one"},{"alias":"empty","target":""}]`))
		case "/api/models/model/one/chat-template":
			_, _ = w.Write([]byte(`{"template":"original"}`))
		case "/tokenize":
			tokenizations.Add(1)
			var input map[string]any
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
			}
			if _, exists := input["chat_template_overrides"]; exists {
				t.Error("saved overrides contaminated explicit preview")
			}
			if input["model"] != "model/one" {
				t.Error("selected model not used", input)
			}
			if reject.Load() {
				w.WriteHeader(400)
				_, _ = w.Write([]byte(`{"error":{"message":"Template rejected"}}`))
			} else {
				_, _ = w.Write([]byte(`{"tokens":[1,2,3]}`))
			}
		case "/detokenize":
			_, _ = w.Write([]byte(`{"prompt":"rendered prompt"}`))
		default:
			t.Errorf("unexpected provider path %q", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()
	root := t.TempDir()
	h := New(root, root, "user-1", nil)
	initial := h.settings.Call(j.New("op", "save-device", "devicePath", filepath.Join(root, "shared/settings.json"), "value", j.New("llmBaseUrl", provider.URL+"/v1", "llmApiKey", "synthetic", "defaultModel", "model/one")))
	if initial.Get("error") != nil {
		t.Fatal(initial.Get("error"))
	}
	request := func(method, path, body string, status int) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		if !h.Serve(w, httptest.NewRequest(method, "http://fixture"+path, strings.NewReader(body)), "user-1", false) {
			t.Fatal("unowned route")
		}
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		var value map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	models := request("GET", "/api/settings/compaction/models", "", 200)["models"].([]any)
	if len(models) != 3 || models[0].(map[string]any)["name"] != "fast → model/one" || models[1].(map[string]any)["name"] != "One" {
		t.Fatal("alias/model order changed", models)
	}
	document := request("GET", "/api/settings/model-templates?model=model%2Fone", "", 200)["document"].(map[string]any)
	if document["original"] != "original" || document["enabled"] != false || document["supported"] != true {
		t.Fatal(document)
	}
	preview := request("POST", "/api/settings/model-templates", `{"model":"model/one","template":"new template","action":"preview","request":{"messages":[],"chat_template_overrides":{"wrong":"ignored"}}}`, 200)
	if preview["prompt"] != "rendered prompt" || preview["count"] != float64(3) {
		t.Fatal(preview)
	}
	saved := request("POST", "/api/settings/model-templates", `{"model":"model/one","template":"new template","enabled":true,"revision":"missing"}`, 200)
	if saved["enabled"] != true || saved["revision"] == "missing" {
		t.Fatal(saved)
	}
	before := tokenizations.Load()
	reject.Store(true)
	rejected := request("POST", "/api/settings/model-templates", `{"model":"model/one","template":"broken template","enabled":true,"revision":"missing"}`, 400)
	if rejected["message"] != "Template rejected" || tokenizations.Load() != before+1 {
		t.Fatal("rejected preview replayed", rejected)
	}
	current, err := response.ReadTemplate("model/one", filepath.Join(root, "model-templates"))
	if err != nil || current.Get("template") != "new template" || current.Get("revision") != saved["revision"] {
		t.Fatalf("failed validation changed template: %v %v", current, err)
	}
	request("POST", "/api/settings/model-templates", `{"model":"other","template":"test","enabled":true,"revision":"missing"}`, 400)
	request("GET", "/api/settings/model-templates?model=unknown", "", 404)
}
