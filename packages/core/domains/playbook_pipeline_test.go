package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Match the current application's profile and finite executor callback wiring.
// These fixture callbacks delegate to the actual native owners.
func connectNativePipeline(h *Handler, provider *ExecutionProvider) {
	h.ConfigureExecution(func(context.Context) ([]any, error) { return []any{"user-1", "clara", "user-2"}, nil })
	provider.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		switch action {
		case "executionPlaybook":
			return h.privateDomainCall(ctx, objectValue(args)), nil
		case "executionSettings", "terminalWorkspace":
			domain := "execution-settings"
			if action == "terminalWorkspace" {
				domain = "terminal-workspace"
			}
			reply := h.privateDomainCall(ctx, j.New("domain", domain, "user", user))
			if reply.Has("error") {
				return nil, errors.New(j.String(reply.Get("error")))
			}
			return reply.Get("result"), nil
		}
		return nil, fmt.Errorf("Unexpected pipeline fixture callback: %s", action)
	}
}

// Canonical completion precedes final admission release. Observe that existing
// guard before admitting the next run, without retrying a rejected admission.
func waitNativePipelineRelease(t *testing.T, provider *ExecutionProvider) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		guards, err := provider.Call(context.Background(), "playbookGuard", "user-1", j.New("op", "list"))
		if err != nil {
			t.Fatal(err)
		}
		if len(values(objectValue(guards).Get("runs"))) == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("Native pipeline retained its admission guard", string(j.Encode(guards)), nativePlaybookPendingCalls(provider))
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func stopNativePipeline(t *testing.T, h *Handler, provider *ExecutionProvider) {
	t.Helper()
	// Testing cancels t.Context before cleanup callbacks execute.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stop := h.privateDomainCall(ctx, j.New("domain", "playbook-queue", "command", "stop"))
	if stop.Has("error") || objectValue(stop.Get("result")).Get("started") != false {
		t.Error("Native pipeline queue did not stop", string(j.Encode(stop)))
	}
	waitNativePipelineRelease(t, provider)
}

// The current script/prompt/tool pipeline runs against its actual native queue,
// JavaScript VM and canonical runtime. Only model HTTP is controlled.
func TestNativeScriptPromptPipelinePreservesCompleteInputsAndReasoning(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"default", "override", "disabled"} {
		t.Run(mode, func(t *testing.T) {
			h, provider, directory := nativeManualFixture(t, `
const catalog=await toolResult("list_playbooks",{});
if(!catalog.ok||!catalog.data.playbooks.some(book=>book.id==="native-queue"))throw new Error("Native tool catalogue lost this playbook");
const scene=await run("prepare.mjs",{env:{SCENE:process.env.scene}});
const candidates=await tool("read_file",{path:process.env.candidates});
const selected=await prompt("choose.md",{context:{scene,candidates},outputType:"json",reasoningEffort:process.env.effort});
process.env.SELECTED=selected;
await run("finish.mjs");`)
			connectNativePipeline(h, provider)
			t.Cleanup(func() { stopNativePipeline(t, h, provider) })
			candidates := string(j.Encode(j.New("candidates", []any{"asset-1", "asset-2"}, "details", strings.Repeat("x", 20000), "end", "complete")))
			files := map[string]string{
				"prepare.mjs":     `console.log(process.env.SCENE);`,
				"choose.md":       "Scene: {{scene}}\nCandidates: {{candidates}}\nReturn the selected IDs as JSON.\n",
				"finish.mjs":      `console.log(JSON.stringify({...JSON.parse(process.env.SELECTED),scene:process.env.scene}));`,
				"candidates.json": candidates,
			}
			for name, source := range files {
				if err := os.WriteFile(filepath.Join(directory, name), []byte(source), 0600); err != nil {
					t.Fatal(err)
				}
			}
			var calls atomic.Int32
			model := httptest.NewServer(withTestTokenizer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/models":
					jsonResponse(w, 200, []any{j.New("id", "fixture", "context", 250000)})
					return
				case "/api/aliases":
					jsonResponse(w, 200, []any{})
					return
				}
				request, err := body(r)
				if err != nil {
					t.Error(err)
					http.Error(w, "invalid model request", 400)
					return
				}
				calls.Add(1)
				messages := string(j.Encode(request.Get("messages")))
				if !strings.Contains(messages, "writing in a notebook") || !strings.Contains(messages, strings.Repeat("x", 20000)) || !strings.Contains(messages, `\"end\":\"complete\"`) {
					t.Error("Prompt lost scene or complete tool output")
				}
				if mode == "disabled" && request.Has("reasoning_effort") || mode == "override" && request.Get("reasoning_effort") != "low" || mode == "default" && request.Get("reasoning_effort") != "medium" {
					t.Error("Prompt/run reasoning selection changed", mode, string(j.Encode(request)))
				}
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"{\\\"selected\\\":[\\\"asset-1\\\",\\\"asset-2\\\"]}\"}}]}\n\ndata: [DONE]\n\n")
			})))
			defer model.Close()
			levels := []any{"low", "medium", "xhigh"}
			if mode == "disabled" {
				levels = []any{}
			}
			if reply := h.setting("user-1", "save-device", j.New("llmBaseUrl", model.URL+"/v1", "defaultModel", "fixture", "contextSize", 250000, "reasoningLevels", levels, "defaultReasoningEffort", "medium", "mcpServers", []any{}, "memoryContext", j.New("enabled", false))); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			for _, user := range []string{"user-1", "clara"} {
				if reply := h.setting(user, "save-user", j.New("workspace", h.root)); reply.Has("error") {
					t.Fatal(string(j.Encode(reply)))
				}
			}
			inputs := j.New("scene", "writing in a notebook", "candidates", filepath.Join(directory, "candidates.json"))
			request := j.New("inputs", inputs)
			if mode != "default" {
				inputs.Set("effort", "low")
				request.Set("reasoning_effort", "xhigh")
			}
			response := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", string(j.Encode(request)), "user-1", true)
			value, err := j.Decode(response.Body.Bytes())
			id := stringValue(objectValue(value).Get("playbookRunId"))
			if err != nil || response.Code != 200 || id == "" {
				t.Fatal("Native pipeline admission failed", err, response.Code, response.Body.String())
			}
			if work := waitManualWork(t, provider, id); work.Get("status") != "done" {
				t.Fatal("Native pipeline failed", string(j.Encode(work)))
			}
			run, err := provider.runtime.Read("getPlaybookRun", id)
			if err != nil || objectValue(run).Get("runAsUserId") != "clara" || objectValue(run).Get("triggeringUserId") != "user-1" || !j.DeepEqual(objectValue(run).Get("inputs"), inputs) {
				t.Fatal("Pipeline changed input or profile ownership", err, string(j.Encode(run)))
			}
			output, err := provider.runtime.Read("getPlaybookRunOutput", id)
			expected := `{"selected":["asset-1","asset-2"],"scene":"writing in a notebook"}`
			if err != nil || !strings.Contains(stringValue(objectValue(output).Get("output")), expected) || calls.Load() != 1 {
				t.Fatal("Pipeline lost its final helper output or repeated model work", err, string(j.Encode(output)), calls.Load())
			}
			events, err := provider.runtime.Read("listPlaybookRunEvents", id)
			completed := false
			for _, row := range values(events) {
				event := objectValue(row)
				completed = completed || event.Get("eventType") == "node:complete" && event.Get("stepId") == "orchestrator"
			}
			if err != nil || !completed {
				t.Fatal("Pipeline lost canonical completion", err, string(j.Encode(events)))
			}
			waitNativePipelineRelease(t, provider)
		})
	}
}

func TestNativeNestedScriptPipelineKeepsArrayInputsThroughStorageAndEnvironment(t *testing.T) {
	t.Parallel()
	h, provider, parent := nativeManualFixture(t, `await runPlaybook("array-probe",{entities:JSON.parse(process.env.entities),empty:[],flag:false,value:7});`)
	connectNativePipeline(h, provider)
	t.Cleanup(func() { stopNativePipeline(t, h, provider) })
	for _, directory := range []string{parent, filepath.Join(h.root, "playbooks/array-probe")} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, "playbook.json"), j.Encode(j.New("name", "Array pipeline", "runAs", "caller")), 0600); err != nil {
			t.Fatal(err)
		}
	}
	child := filepath.Join(h.root, "playbooks/array-probe")
	if err := os.WriteFile(filepath.Join(child, "playbook.js"), []byte(`await run("echo.mjs");`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(child, "echo.mjs"), []byte(`console.log(JSON.stringify({entities:JSON.parse(process.env.entities),empty:JSON.parse(process.env.empty),flag:process.env.flag,value:process.env.value}));`), 0600); err != nil {
		t.Fatal(err)
	}
	entities := []any{" Μαίρη ", "Name \"quoted\"\nsecond line"}
	response := nativePlaybookRequest(t, h, "POST", "/api/playbooks/native-queue/run", string(j.Encode(j.New("inputs", j.New("entities", entities)))), "user-1", true)
	decoded, err := j.Decode(response.Body.Bytes())
	id := stringValue(objectValue(decoded).Get("playbookRunId"))
	if err != nil || response.Code != 200 || id == "" {
		t.Fatal("Array pipeline admission failed", err, response.Code, response.Body.String())
	}
	work := waitManualWork(t, provider, id)
	waitNativePipelineRelease(t, provider)
	output, err := provider.runtime.Read("getPlaybookRunOutput", id)
	value, parseErr := j.Decode([]byte(stringValue(objectValue(output).Get("output"))))
	if err != nil || parseErr != nil || work.Get("status") != "done" || !j.DeepEqual(value, j.New("entities", entities, "empty", []any{}, "flag", "false", "value", "7")) || !j.DeepEqual(objectValue(work.Get("inputs")).Get("entities"), entities) {
		t.Fatal("Nested array pipeline changed persisted or process input", err, parseErr, string(j.Encode(work)), string(j.Encode(output)))
	}
}
