package domains

import (
	"context"

	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"

	"testing"

	"github.com/aristath/go-playbook-runtime/helpers"
	javascript "github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if process.Child() != nil {
			os.Exit(127)
		}
		return
	}
	if handled, err := helpers.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if handled, err := javascript.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func TestDiagnosticsAndHealthUseNativeSettingsAudioAndRetainedExecutionFacts(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer synthetic" {
			t.Error("Configured LLM credential lost")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"model"}]}`))
	}))
	defer provider.Close()
	root, app := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(app, "package.json"), []byte(`{"version":"1.2.3"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(app, "data"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(app, "data/runtime.json"), []byte(`{"audio":{"wakeRoot":"wake"},"media":{"ttsTimeoutMs":5000}}`), 0600); err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if user != "user-1" {
			t.Error("Diagnostic profile context lost")
		}
		switch action {
		case "domainObservations":
			return nil, nil
		case "diagnosticPlaybooks":
			return j.New("result", []any{}), nil
		case "audio":
			if objectValue(args).Get("op") != "recognition-status" || objectValue(objectValue(args).Get("config")).Get("audioConfigPath") != filepath.Join(app, "data/audio.json") {
				t.Error("Health did not use the current native audio owner/configuration", args)
			}
			return j.New("result", j.New("ok", true, "device", "cpu", "models", j.New("revision", "pinned"))), nil
		case "diagnosticMcp":
			configs := objectValue(args).Get("configs").([]any)
			if objectValue(configs[0]).Get("command") != filepath.Join(root, "bin", "server") {
				t.Errorf("MCP shorthand not expanded: %s", j.Encode(args))
			}
			return j.New("result", j.New("connected", []any{}, "servers", []any{j.New("name", "private", "status", "unavailable", "reason", "authentication_failed")})), nil
		}
		return nil, errors.New("Unexpected execution fact")
	})
	defer h.Close()
	saved := h.settings.Call(j.New("op", "save-device", "devicePath", filepath.Join(root, "shared", "settings.json"), "value", j.New("llmBaseUrl", provider.URL+"/v1", "llmApiKey", "synthetic", "defaultModel", "model", "mcpServers", []any{j.New("name", "private", "command", "@/bin/server")})))
	if saved.Get("error") != nil {
		t.Fatal(saved.Get("error"))
	}
	w := httptest.NewRecorder()
	if !h.Serve(w, httptest.NewRequest("GET", "http://fixture/api/diagnostics", nil), "user-1", false) || w.Code != 200 {
		t.Fatalf("Diagnostic route failed: %d %s", w.Code, w.Body.String())
	}
	value, err := j.Decode(w.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	result := objectValue(value)
	if objectValue(result.Get("core")).Get("version") != "1.2.3" || objectValue(result.Get("llm")).Get("ok") != true || objectValue(result.Get("disk")).Get("ok") != true || objectValue(result.Get("audioTranscription")).Get("device") != "cpu" || objectValue(result.Get("mcp")).Get("ok") != false {
		t.Fatalf("Incomplete actual diagnostic response: %s", w.Body.String())
	}
	w = httptest.NewRecorder()
	if !h.Serve(w, httptest.NewRequest("GET", "http://fixture/api/health", nil), "user-1", false) || w.Code != 200 {
		t.Fatal("Native health route failed", w.Code, w.Body.String())
	}
	value, err = j.Decode(w.Body.Bytes())
	if err != nil || objectValue(objectValue(value).Get("llm")).Get("ok") != true || objectValue(objectValue(objectValue(value).Get("audioTranscription")).Get("models")).Get("revision") != "pinned" {
		t.Fatal("Native health lost verified provider readiness", w.Body.String(), err)
	}
}
