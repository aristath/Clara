package domains

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestRequestToolsMatchActualTypeScriptPredecessor(t *testing.T) {
	app, _ := filepath.Abs("../../..")
	for _, name := range []string{"shell", "url"} {
		data, err := os.ReadFile("testdata/" + name + "-application-predecessor.json")
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := j.Decode(data)
		if err != nil {
			t.Fatal(err)
		}
		for _, value := range values(objectValue(decoded).Get("captures")) {
			row := objectValue(value)
			t.Run(name+"-"+stringValue(row.Get("label")), func(t *testing.T) {
				h := New(t.TempDir(), app, "user-1", nil)
				defer h.Close()
				if settings := objectValue(row.Get("settings")); settings != nil {
					if saved := h.setting("user-1", "save-device", settings); saved.Get("error") != nil {
						t.Fatal(string(j.Encode(saved)))
					}
				}
				tool := "run_shell"
				if name == "url" {
					tool = "read_url"
				}
				request := j.New("callId", row.Get("label"))
				var reply *j.Object
				if row.Get("mode") == "callback" {
					q := j.New("domain", "tool", "op", tool, "args", row.Get("args"), "callId", row.Get("label"), "toolInvocation", j.New("user", "user-1", "name", tool))
					if name == "shell" {
						reply = h.beginShellTool(context.Background(), q)
					} else {
						reply = h.beginURLTool(context.Background(), q)
					}
				} else {
					reply = h.InvokeTool(context.Background(), "user-1", tool, objectValue(row.Get("args")), request)
				}
				expected := objectValue(row.Get("expected"))
				if effect := objectValue(objectValue(reply.Get("next")).Get("effect")); effect != nil {
					outcome := j.New("result", row.Get("raw"))
					if name == "shell" {
						if effect.Get("kind") != "shell" {
							t.Fatal(string(j.Encode(effect)))
						}
						original := objectValue(values(row.Get("calls"))[0]).Copy().Without("kind")
						options := objectValue(original.Get("options")).Copy()
						env := objectValue(options.Get("env")).Copy().Merge(j.New("CLARA_DATA_DIR", h.root, "CLARA_APP_ROOT", h.appRoot))
						options.Set("env", env)
						original.Set("options", options)
						actual := j.New("command", effect.Get("command"), "options", effect.Without("kind", "command"))
						if !j.DeepEqual(actual, original) {
							t.Fatalf("Request got %s; predecessor %s", j.Encode(actual), j.Encode(original))
						}
						if strings.Contains(stringValue(row.Get("label")), "provider-error") {
							outcome = j.New("error", expected.Get("error"))
						}
					} else {
						if effect.Get("kind") != "url-summarizer" {
							t.Fatal(string(j.Encode(effect)))
						}
						var call *j.Object
						for _, value := range values(row.Get("calls")) {
							if objectValue(value).Get("kind") == "HTTP" {
								call = objectValue(value)
							}
						}
						if call != nil {
							body, err := j.Decode([]byte(stringValue(objectValue(call.Get("options")).Get("body"))))
							if err != nil || !j.DeepEqual(effect.Get("body"), body) {
								t.Fatalf("Request got %s; predecessor %s", j.Encode(effect), j.Encode(call))
							}
						}
						base := j.Trim(stringValue(objectValue(row.Get("settings")).Get("urlSummarizerBaseUrl")))
						if base == "" && call != nil {
							base = strings.TrimSuffix(stringValue(call.Get("url")), "/v1/articles/read")
						}
						if base != "" && effect.Get("baseURL") != base {
							t.Fatalf("Connection setting changed: %s; expected %s", j.Encode(effect), base)
						}
						raw := objectValue(row.Get("raw")).Copy()
						status, _ := raw.Get("status").(float64)
						if status >= 200 && status < 300 {
							body, err := j.Decode([]byte(stringValue(raw.Get("body"))))
							if err != nil {
								outcome = j.New("error", expected.Get("error"))
							} else {
								raw.Set("body", body)
								outcome = j.New("result", raw)
							}
						}
						label := stringValue(row.Get("label"))
						if strings.Contains(label, "provider-error") || strings.Contains(label, "invalid-endpoint") || strings.Contains(label, "non-http-endpoint") {
							outcome = j.New("error", expected.Get("error"))
						}
					}
					cancelled, cancel := context.WithCancel(context.Background())
					cancel()
					reply = h.InvokeTool(cancelled, "user-1", tool, nil, request.Copy().Merge(j.New("next", reply.Get("next"), "outcome", outcome)))
					for count := 0; count < 3 && objectValue(reply.Get("next")).Get("completed") == nil; count++ {
						if objectValue(reply.Get("next")).Get("effect") != nil {
							t.Fatal("Accepted effect was requested again", string(j.Encode(reply)))
						}
						reply = h.InvokeTool(cancelled, "user-1", tool, nil, request.Copy().Merge(j.New("next", reply.Get("next"))))
					}
				}
				if reply.Get("error") != expected.Get("error") || !j.DeepEqual(reply.Get("result"), expected.Get("result")) {
					t.Fatalf("Got %s; predecessor %s", j.Encode(reply), j.Encode(expected))
				}
				frame := objectValue(reply.Get("next"))
				if frame.Get("completed") == nil {
					t.Fatal("Outcome was not retained", string(j.Encode(reply)))
				}
				replacement := New(h.root, app, "user-1", nil)
				defer replacement.Close()
				replayed := replacement.InvokeTool(context.Background(), "user-1", tool, j.New("url", "changed", "command", "changed"), j.New("next", frame))
				if replayed.Get("error") != reply.Get("error") || !j.DeepEqual(replayed.Get("result"), reply.Get("result")) || objectValue(replayed.Get("next")).Get("effect") != nil {
					t.Fatal("Owner replacement repeated an accepted effect", string(j.Encode(replayed)))
				}
			})
		}
	}
}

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
