package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRequestToolPresentationRepairRetainsTheAcceptedProviderResponse(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, name := range []string{"run_shell", "read_url"} {
		t.Run(name, func(t *testing.T) {
			copied := t.TempDir()
			for _, file := range []string{"tools/registry.json", "llm-strings.json"} {
				data, err := os.ReadFile(filepath.Join(app, "data", file))
				if err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(copied, "data", file)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			h := New(t.TempDir(), copied, "user-1", nil)
			defer h.Close()
			args := j.New("command", "Never execute a second command")
			raw := j.New("stdout", "Accepted output", "stderr", "Original warning", "exitCode", 7)
			if name == "read_url" {
				args = j.New("url", "https://controlled.fixture/")
				raw = j.New("status", 200, "body", j.New("ok", true, "url", "https://controlled.fixture/", "summary", "Accepted article", "content", "Saved content", "contentChars", 13))
			}
			initial := h.InvokeTool(context.Background(), "user-1", name, args, j.New("callId", "accepted-request"))
			if initial.Get("error") != nil || objectValue(objectValue(initial.Get("next")).Get("effect")) == nil {
				t.Fatal(string(j.Encode(initial)))
			}
			accepted := h.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", initial.Get("next"), "outcome", j.New("result", raw)))
			frame := objectValue(accepted.Get("next"))
			if !j.DeepEqual(frame.Get("providerResult"), raw) || frame.Get("effect") != nil {
				t.Fatal("Raw response was not retained first", string(j.Encode(accepted)))
			}
			path := filepath.Join(copied, "data/llm-strings.json")
			if err := os.Rename(path, path+"-held"); err != nil {
				t.Fatal(err)
			}
			replacement := New(h.root, copied, "user-1", nil)
			defer replacement.Close()
			waiting := replacement.InvokeTool(context.Background(), "user-1", name, j.New("command", "changed", "url", "changed"), j.New("next", frame))
			pending := objectValue(waiting.Get("next"))
			if waiting.Get("retryable") != true || pending.Get("completed") != nil || pending.Get("effect") != nil || !j.DeepEqual(pending.Get("providerResult"), raw) {
				t.Fatal("Presentation failure lost the accepted response", string(j.Encode(waiting)))
			}
			if err := os.Rename(path+"-held", path); err != nil {
				t.Fatal(err)
			}
			cancelled, cancel := context.WithCancel(context.Background())
			cancel()
			completed := replacement.InvokeTool(cancelled, "user-1", name, nil, j.New("next", pending))
			if completed.Get("error") != nil || objectValue(completed.Get("next")).Get("completed") == nil {
				t.Fatal(string(j.Encode(completed)))
			}
			if !strings.Contains(stringValue(objectValue(completed.Get("result")).Get("text")), "Accepted") {
				t.Fatal("Accepted output changed", string(j.Encode(completed)))
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			last := New(h.root, copied, "user-1", nil)
			defer last.Close()
			replay := last.InvokeTool(context.Background(), "user-1", name, nil, j.New("next", completed.Get("next")))
			if replay.Get("error") != nil || !j.DeepEqual(replay.Get("result"), completed.Get("result")) || objectValue(replay.Get("next")).Get("effect") != nil {
				t.Fatal("Completed replay reread presentation or repeated the effect", string(j.Encode(replay)))
			}
		})
	}
}

func TestURLToolRetainsFullProviderContentAndPresentsRequestedDetail(t *testing.T) {
	for _, mode := range []string{"no-summary", "summary", "include-content"} {
		t.Run(mode, func(t *testing.T) {
			h := New(t.TempDir(), contextApp(t), "user-1", nil)
			t.Cleanup(h.Close)
			if reply := h.setting("user-1", "save-device", j.New("urlSummarizerBaseUrl", "http://controlled.fixture")); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			args := j.New("url", "https://example.com/article")
			if mode == "include-content" {
				args.Set("include_content", true)
			}
			first := h.InvokeTool(t.Context(), "user-1", "read_url", args, j.New("callId", "article"))
			effect := objectValue(objectValue(first.Get("next")).Get("effect"))
			if first.Has("error") || effect.Get("kind") != "url-summarizer" || effect.Get("baseURL") != "http://controlled.fixture" || !j.DeepEqual(effect.Get("body"), j.New("url", "https://example.com/article", "refresh", false, "includeContent", true)) {
				t.Fatal("URL request dropped source content", string(j.Encode(first)))
			}
			summary := "Concise summary."
			if mode == "no-summary" {
				summary = ""
			}
			raw := j.New("status", 200, "body", j.New("ok", true, "url", "https://example.com/article", "finalUrl", "https://example.com/article", "title", "Article", "cacheStatus", "hit", "status", "ok", "method", "cache", "summary", summary, "content", "# Article\n\nUseful content.", "contentChars", 27))
			accepted := h.InvokeTool(t.Context(), "user-1", "read_url", nil, j.New("next", first.Get("next"), "outcome", j.New("result", raw)))
			result := invokeUntilCompleted(t, h, t.Context(), "user-1", "read_url", nil, j.New("next", accepted.Get("next")))
			text := stringValue(objectValue(result.Get("result")).Get("text"))
			if result.Has("error") || strings.Contains(text, "## Summary") != (summary != "") || strings.Contains(text, "Concise summary.") != (summary != "") || strings.Contains(text, "## Content") != (mode != "summary") || strings.Contains(text, "Useful content.") != (mode != "summary") {
				t.Fatal("URL presentation changed default/requested detail", string(j.Encode(result)))
			}
			invalid := h.InvokeTool(t.Context(), "user-1", "read_url", j.New("url", j.New("href", "https://example.com")), j.New("callId", "bad-url"))
			if invalid.Get("error") == nil || objectValue(invalid.Get("next")).Get("effect") != nil {
				t.Fatal("object URL reached provider", string(j.Encode(invalid)))
			}
		})
	}
}

func TestShellToolPreparesNativeEnvironmentAndNormalizesTimeoutWithoutEffects(t *testing.T) {
	h := New(t.TempDir(), contextApp(t), "user-1", nil)
	t.Cleanup(h.Close)
	for index, test := range []struct {
		timeout any
		want    any
	}{
		{float64(1), float64(1000)}, {float64(-1), nil}, {float64(5000), float64(3600000)}, {"30", float64(30000)},
	} {
		reply := h.InvokeTool(t.Context(), "user-1", "run_shell", j.New("command", "printf original", "cwd", "/tmp", "timeout", test.timeout), j.New("callId", j.String(float64(index))))
		effect := objectValue(objectValue(reply.Get("next")).Get("effect"))
		if reply.Has("error") || effect.Get("command") != "printf original" || effect.Get("cwd") != "/tmp" || effect.Get("timeoutMs") != test.want || !j.DeepEqual(effect.Get("env"), j.New("CLARA_USER_ID", "user-1", "CLARA_DATA_DIR", h.root, "CLARA_APP_ROOT", h.appRoot)) {
			t.Fatal("native shell preparation changed", string(j.Encode(reply)))
		}
	}
	for index, args := range []*j.Object{j.New("command", j.New("cmd", "true")), j.New("command", "true", "timeout", "30seconds")} {
		reply := h.InvokeTool(t.Context(), "user-1", "run_shell", args, j.New("callId", "invalid-"+j.String(float64(index))))
		if reply.Get("error") == nil || objectValue(reply.Get("next")).Get("effect") != nil {
			t.Fatal("invalid shell input reached execution", string(j.Encode(reply)))
		}
	}
}
