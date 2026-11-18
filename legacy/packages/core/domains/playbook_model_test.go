package domains

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func playbookModelFixture(t *testing.T, h *Handler) (*executionRuntime, *j.Object, *j.Object, *j.Object) {
	t.Helper()
	settings := objectValue(h.setting("user-1", "load", nil).Get("result"))
	x, err := h.executionOwner(t.Context(), j.New("executionHost", "queue-provider"))
	if err != nil {
		t.Fatal(err)
	}
	job := j.New("id", "playbook-agent-job", "name", "spawn_clara_agent", "callId", "selected-call", "args", j.New("prompt", "Literal input"),
		"owner", j.New("userId", "user-1", "runId", "original-run", "profile", "playbooks", "workspace", "/selected/workspace"), "status", "running")
	scope := j.New("profile", "playbooks", "settings", settings)
	runtime := j.New("client", j.New("baseURL", settings.Get("llmBaseUrl"), "apiKey", "", "priority", "normal"), "model", "queue-model", "mcpHandles", []any{}, "playbookCwd", "/selected/playbook-cwd")
	effect := j.New("kind", "playbook-agent", "prompt", "Literal input", "systemPrompt", "Selected agent instructions", "temperature", 0.37,
		"scope", scope, "context", j.New("playbookId", "selected-playbook", "playbookRunId", "selected-run", "profile", "playbooks", "agentRuntime", runtime))
	if err := os.WriteFile(filepath.Join(h.root, "CONTEXT.md"), []byte("Workspace={{WORKSPACE}}\nBook={{PLAYBOOK_ID}}\nCWD={{PLAYBOOK_CWD}}\nExtra={{ADDITIONAL_INSTRUCTIONS}}\n{{CHAT_MESSAGES}}"), 0600); err != nil {
		t.Fatal(err)
	}
	frame := j.New("callId", jobInvocation(job), "toolInvocation", j.New("name", "spawn_clara_agent", "user", "user-1"), "effect", effect)
	return x, job, frame, effect
}

func TestNativeModelPreparationCanRecoverWithoutClaimingInferenceStarted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := New(t.TempDir(), "", "user-1", func(context.Context, string, string, any) (any, error) { return j.New(), nil })
		defer h.Close()
		x, err := h.executionOwner(t.Context(), j.New("executionHost", "preparation-test"))
		if err != nil {
			t.Fatal(err)
		}
		frame := j.New("callId", "unstarted", "toolInvocation", j.New("name", "spawn_clara_agent", "user", "user-1"),
			"nativeModel", j.New("operation", "preparing", "started", false))
		attempts, requests := 0, 0
		reply, err := x.retainModelExchange(t.Context(), frame, "preparing", func(start func() error) (any, error) {
			attempts++
			if attempts == 1 {
				return nil, conversations.JobStorageUnavailable("selected context temporarily unavailable")
			}
			if err := start(); err != nil {
				return nil, err
			}
			requests++
			return "prepared once", nil
		})
		if err != nil || reply.Get("value") != "prepared once" || attempts != 2 || requests != 1 {
			t.Fatal("preparation failure became an uncertain or repeated model request", err, attempts, requests, string(j.Encode(reply)))
		}
	})
}

func TestNativePlaybookModelKeepsPagedToolResultsInsideTheModelBoundary(t *testing.T) {
	var requests atomic.Int32
	var path string
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		w.Header().Set("Content-Type", "text/event-stream")
		if requests.Add(1) == 1 {
			call := j.New("index", 0, "id", "bounded-file", "function", j.New("name", "read_file", "arguments", string(j.Encode(j.New("path", path)))))
			fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", j.New("tool_calls", []any{call}))})))
			return
		}
		found := false
		for _, value := range values(input.Get("messages")) {
			message := objectValue(value)
			if message.Get("role") == "tool" {
				text := stringValue(message.Get("content"))
				found = text != "" && !strings.Contains(text, "RAW-TAIL-MUST-NOT-FIT")
			}
		}
		if !found {
			t.Error("a model tool received the complete unbounded source")
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Bounded answer\"}}]}\n\ndata: [DONE]\n\n")
	})
	path = filepath.Join(h.root, "large.txt")
	if err := os.WriteFile(path, []byte(strings.Repeat("x", 20000)+"RAW-TAIL-MUST-NOT-FIT"), 0600); err != nil {
		t.Fatal(err)
	}
	x, job, frame, effect := playbookModelFixture(t, h)
	objectValue(effect.Get("context")).Set("modelFacing", false)
	original := h.effect
	var mu sync.Mutex
	var read *j.Object
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && objectValue(pending.Get("toolInvocation")).Get("name") == "read_file" && pending.Get("completed") != nil {
			mu.Lock()
			read = objectValue(j.Clone(objectValue(pending.Get("completed")).Get("result")))
			mu.Unlock()
		}
		return original(ctx, action, user, args)
	}
	reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "paged-model-tools")
	if err != nil || reply.Get("failure") != nil || objectValue(reply.Get("value")).Get("result") != "Bounded answer" || requests.Load() != 2 {
		t.Fatal("model tool did not finish through its selected context", err, requests.Load(), string(j.Encode(reply)))
	}
	mu.Lock()
	result := objectValue(j.Clone(read))
	mu.Unlock()
	// The existing file owner allows 4,000 estimated tokens: 12,000 ASCII
	// characters after reserving its paging envelope.
	if len(stringValue(result.Get("text"))) != 12000 || objectValue(result.Get("data")).Get("nextOffset") != float64(12000) {
		t.Fatal("model tools lost their original paged read contract", string(j.Encode(objectValue(result.Get("data")))))
	}
	if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil {
		t.Fatal(err)
	}
}

func TestNativePlaybookAgentPreservesSelectedContextAndMCPUntilPublication(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		request := requests.Add(1)
		text := string(j.Encode(input.Get("messages")))
		if input.Get("model") != "queue-model" || input.Get("temperature") != 0.37 || input.Get("stream") != true ||
			!strings.Contains(text, "/selected/workspace") || !strings.Contains(text, "selected-playbook") || !strings.Contains(text, "/selected/playbook-cwd") || !strings.Contains(text, "Selected agent instructions") || !strings.Contains(text, "Literal input") {
			t.Error("native playbook exchange changed its selected runtime", string(j.Encode(input)))
		}
		if request == 1 && !strings.Contains(string(j.Encode(input.Get("tools"))), "mcp:selected") || request == 2 && !strings.Contains(string(j.Encode(input.Get("tools"))), "mcp__selected__probe") {
			t.Error("selected MCP discovery or loaded schema was lost", string(j.Encode(input.Get("tools"))))
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if request == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"selected-schema\",\"function\":{\"name\":\"tools_list\",\"arguments\":\"{\\\"group\\\":\\\"mcp:selected\\\"}\"}}]}}]}\n\ndata: [DONE]\n\n")
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Native playbook answer α🐾\"}}]}\n\ndata: [DONE]\n\n")
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	runtime := objectValue(objectValue(effect.Get("context")).Get("agentRuntime"))
	runtime.Set("mcpHandles", []any{j.New("id", "selected-handle", "name", "selected", "generation", "original-generation",
		"tools", []any{j.New("name", "probe", "description", "Selected probe", "inputSchema", j.New("type", "object"))})})
	var mu sync.Mutex
	leases, releases := 0, 0
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			mu.Lock()
			defer mu.Unlock()
			switch q.Get("operation") {
			case "retain-generation":
				if objectValue(q.Get("fields")).Get("generation") != "original-generation" {
					t.Error("native exchange selected a replacement MCP connection")
				}
				leases++
			case "release":
				releases++
			default:
				t.Error("native selected exchange reacquired the pool", string(j.Encode(q)))
			}
			return j.New(), nil
		}
		return original(ctx, action, user, args)
	}
	reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "selected-exchange")
	value, failure := providerOutcome(reply)
	if err != nil || failure != nil || objectValue(value).Get("result") != "Native playbook answer α🐾" || requests.Load() != 2 || !j.DeepEqual(objectValue(value).Get("toolsSeen"), []any{"tools_list"}) {
		t.Fatal("native selected model exchange failed", err, failure, string(j.Encode(reply)))
	}
	mu.Lock()
	if leases != 1 || releases != 0 {
		t.Error("selected connection was not retained through canonical publication", leases, releases)
	}
	mu.Unlock()
	if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if releases != 1 {
		t.Fatal("published exchange did not release its selected connection", releases)
	}
}

func TestNativePlaybookAgentRepairsPublicationWithoutRepeatingInference(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Already accepted\"}}]}\n\ndata: [DONE]\n\n")
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	original := h.effect
	var unavailable atomic.Bool
	unavailable.Store(true)
	ready := make(chan struct{}, 1)
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		pending := objectValue(objectValue(args).Get("pending"))
		if action == "domainObservations" && objectValue(pending.Get("nativeModel")).Get("reply") != nil && unavailable.Load() {
			select {
			case ready <- struct{}{}:
			default:
			}
			return nil, errors.New("publication temporarily unavailable")
		}
		return original(ctx, action, user, args)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	completed := make(chan *j.Object, 1)
	failed := make(chan error, 1)
	go func() {
		reply, err := x.nativePlaybookAgent(ctx, job, frame, effect, "accepted-exchange")
		completed <- reply
		failed <- err
	}()
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		unavailable.Store(false)
		t.Fatal("native playbook exchange did not reach publication repair")
	}
	cancel()
	unavailable.Store(false)
	var accepted *j.Object
	select {
	case accepted = <-completed:
	case <-time.After(5 * time.Second):
		t.Fatal("accepted playbook result did not recover")
	}
	if err := <-failed; err != nil || objectValue(accepted.Get("value")).Get("result") != "Already accepted" {
		t.Fatal("cancelled publication lost a returned answer", err, string(j.Encode(accepted)))
	}
	replayed, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "accepted-exchange")
	if err != nil || !j.DeepEqual(accepted, replayed) || requests.Load() != 1 {
		t.Fatal("publication repair repeated inference", err, requests.Load(), string(j.Encode(replayed)))
	}
}

func TestPlaybookAgentToolDispatchUsesTheNativeExchange(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, _ *j.Object) {
		requests.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Native registry answer\"}}]}\n\ndata: [DONE]\n\n")
	})
	x, job, _, effect := playbookModelFixture(t, h)
	selected := objectValue(effect.Get("context")).Copy().Merge(j.New("permissionScope", effect.Get("scope"), "workspace", "/selected/workspace", "agentRunner", true))
	if err := x.registerToolContext(t.Context(), job, selected); err != nil {
		t.Fatal(err)
	}
	original := h.effect
	physicalRequests := 0
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		if action == "jobProvider" && objectValue(args).Get("command") == "start" {
			physicalRequests++
			physical := objectValue(objectValue(objectValue(args).Get("input")).Get("effect"))
			if physical.Get("kind") != "playbook-model-request" || objectValue(physical.Get("request")).Get("protected") != true {
				t.Error("native loop delegated more than its physical Go model request", string(j.Encode(args)))
			}
		}
		return original(ctx, action, user, args)
	}
	value, err := x.invokeTool(t.Context(), job)
	if err != nil || value != "Native registry answer" || requests.Load() != 1 || physicalRequests != 1 {
		t.Fatal("registry did not use native playbook model execution", err, value, requests.Load())
	}
}

func TestNativePlaybookAgentRetainsPartialPinsUntilAcknowledgement(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { requests.Add(1) })
	x, job, frame, effect := playbookModelFixture(t, h)
	objectValue(objectValue(effect.Get("context")).Get("agentRuntime")).Set("mcpHandles", []any{
		j.New("name", "first", "generation", "first-generation", "tools", []any{}),
		j.New("name", "second", "generation", "second-generation", "tools", []any{}),
	})
	active := map[string]bool{}
	original := h.effect
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" {
			fields := objectValue(q.Get("fields"))
			if q.Get("operation") == "retain-generation" {
				if fields.Get("generation") == "second-generation" {
					return nil, errors.New("Selected connection is temporarily unavailable")
				}
				active[stringValue(fields.Get("id"))] = true
			} else if q.Get("operation") == "release" {
				delete(active, stringValue(fields.Get("id")))
			}
			return j.New(), nil
		}
		return original(ctx, action, user, args)
	}
	reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "partial-pins")
	if err != nil || objectValue(reply.Get("failure")).Get("message") != "Selected connection is temporarily unavailable" || requests.Load() != 0 || len(active) != 1 {
		t.Fatal("partial preparation lost its selected connection or dispatched inference", err, string(j.Encode(reply)), requests.Load(), active)
	}
	replayed, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "partial-pins")
	if err != nil || !j.DeepEqual(reply, replayed) || len(active) != 1 {
		t.Fatal("failed preparation replay changed its held connections", err, active)
	}
	if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil || len(active) != 0 {
		t.Fatal("publication acknowledgement did not release partial preparation", err, active)
	}
}

func TestNativePlaybookAgentCancellationRetainsItsOriginalOutcome(t *testing.T) {
	started := make(chan struct{})
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(_ http.ResponseWriter, r *http.Request, _ *j.Object) {
		requests.Add(1)
		close(started)
		<-r.Context().Done()
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	finished, failed := make(chan *j.Object, 1), make(chan error, 1)
	go func() {
		reply, err := x.nativePlaybookAgent(ctx, job, frame, effect, "cancelled-exchange")
		finished <- reply
		failed <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("selected native model did not start")
	}
	cancel()
	var reply *j.Object
	select {
	case reply = <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("cancellation did not settle the model's original outcome")
	}
	if err := <-failed; err != nil || objectValue(reply.Get("failure")).Get("message") == nil {
		t.Fatal("cancelled physical exchange lost its outcome", err, string(j.Encode(reply)))
	}
	replayed, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "cancelled-exchange")
	if err != nil || !j.DeepEqual(reply, replayed) || requests.Load() != 1 {
		t.Fatal("cancelled model exchange was repeated", err, requests.Load())
	}
}

func TestNativePlaybookAgentRepairsChildAcknowledgementsBeforeReleasingMCP(t *testing.T) {
	h := nativeQueueFixture(t, func(http.ResponseWriter, *http.Request, *j.Object) { t.Error("cleanup dispatched inference") })
	if err := os.MkdirAll(filepath.Join(h.root, "users", "user-1"), 0700); err != nil {
		t.Fatal(err)
	}
	x, _, _, _ := playbookModelFixture(t, h)
	owner := j.New("userId", "user-1", "runId", "parent-run", "profile", "playbooks", "workspace", h.root, "parentJobId", "parent", "playbookRunId", "playbook-run")
	frame := j.New("playbookAgent", j.New("leases", []any{"selected-lease"}, "publications", []any{j.New("name", "chat_write_file", "callId", "child", "owner", owner)}))
	original := h.effect
	var unavailable atomic.Bool
	unavailable.Store(true)
	var releases atomic.Int32
	ready := make(chan struct{}, 1)
	h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
		q := objectValue(args)
		if action == "domainObservations" && q.Get("settled") == "parent-run:child" && unavailable.Load() {
			select {
			case ready <- struct{}{}:
			default:
			}
			return nil, errors.New("child publication acknowledgement temporarily unavailable")
		}
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "release" {
			releases.Add(1)
		}
		return original(ctx, action, user, args)
	}
	done := make(chan error, 1)
	go func() { done <- x.releasePlaybookAgent(t.Context(), "user-1", frame) }()
	select {
	case <-ready:
	case err := <-done:
		t.Fatal("child acknowledgement ended before reaching publication", err)
	case <-time.After(5 * time.Second):
		unavailable.Store(false)
		t.Fatal("child acknowledgement did not reach its existing recovery path")
	}
	if releases.Load() != 0 {
		t.Fatal("selected connection released before child acknowledgement")
	}
	unavailable.Store(false)
	select {
	case err := <-done:
		if err != nil || releases.Load() != 1 {
			t.Fatal("child acknowledgement did not recover before release", err, releases.Load())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("child acknowledgement did not automatically recover")
	}
}

func TestNativePlaybookPromptStreamsAndRetainsDataOnlyOutcome(t *testing.T) {
	var requests atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		request := requests.Add(1)
		if len(values(input.Get("tools"))) != 0 {
			t.Error("data-only prompt advertised tools")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if request == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Thinking\",\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"never-read\\\"}\"}}]}}]}\n\ndata: [DONE]\n\n")
		} else {
			messages := values(input.Get("messages"))
			seen := false
			for _, value := range messages {
				message := objectValue(value)
				if message.Get("role") == "tool" {
					seen = true
					if message.Get("tool_call_id") != "acc-1" || message.Get("content") != "Error: Tools are disabled for this prompt" {
						t.Error("disabled tool or fallback identity changed", string(j.Encode(message)))
					}
				}
			}
			if !seen {
				t.Error("disabled tool outcome was not returned to the model")
			}
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"\\ufeff\"}}]}\n\ndata: [DONE]\n\n")
		}
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	frame.Del("toolInvocation")
	frame.Set("domain", "playbook-action")
	frame.Set("user", "user-1")
	effect.Set("useTools", false)
	effect.Set("stepId", "draft")
	effect.Set("prompt", "Literal prompt")
	objectValue(effect.Get("context")).Set("parentJobId", "real-coordinator")
	chunks := []string{}
	emit := func(event *j.Object) error {
		if event.Get("type") != "node:token" || event.Get("id") != "draft" {
			t.Error("prompt stream identity changed", string(j.Encode(event)))
		}
		chunks = append(chunks, stringValue(event.Get("text")))
		return nil
	}
	reply, err := x.nativePlaybookPrompt(t.Context(), job, frame, effect, "root-prompt", emit)
	value, failure := providerOutcome(reply)
	if err != nil || failure != nil || objectValue(value).Get("result") != "Error: Tools are disabled for this prompt" || requests.Load() != 2 {
		t.Fatal("native prompt lost fallback or repeated an effect", err, failure, string(j.Encode(reply)))
	}
	hr := strings.Repeat("─", 60)
	want := []string{hr + "\n[SYSTEM]\nSelected agent instructions\n", hr + "\n[PROMPT]\nLiteral prompt\n" + hr + "\n[RESPONSE]\n", "Thinking", "\n" + hr + "\n[TOOL CALL] read_file\n{\"path\":\"never-read\"}\n", hr + "\n[TOOL RESULT] read_file\nError: Tools are disabled for this prompt\n" + hr + "\n[RESPONSE 1]\n", "\ufeff", "\n" + hr + "\n"}
	if !reflect.DeepEqual(chunks, want) {
		t.Fatal("prompt stream changed", chunks, want)
	}
	before := len(chunks)
	replayed, err := x.nativePlaybookPrompt(t.Context(), job, frame, effect, "root-prompt", emit)
	if err != nil || !j.DeepEqual(reply, replayed) || requests.Load() != 2 || len(chunks) != before {
		t.Fatal("accepted prompt replay repeated headers or inference", err)
	}
}

func TestNativePlaybookMissingToolIDsKeepDistinctAcceptedWrites(t *testing.T) {
	var requests atomic.Int32
	var path string
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		index := requests.Add(1)
		delta := j.New("content", "Original missing-ID answer")
		if index < 3 {
			text := "x"
			if index == 2 {
				text = "y"
			}
			delta = j.New("tool_calls", []any{j.New("index", 0, "function", j.New("name", "write_file", "arguments", string(j.Encode(j.New("path", path, "content", text, "append", true)))))})
		} else {
			ids := []any{}
			for _, value := range values(input.Get("messages")) {
				message := objectValue(value)
				if message.Get("role") == "tool" {
					ids = append(ids, message.Get("tool_call_id"))
				}
			}
			if len(ids) != 2 || ids[0] == ids[1] || ids[0] == "" || ids[1] == "" {
				t.Error("fallback tool identities collided", ids)
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
	})
	path = filepath.Join(h.root, "counter")
	x, job, frame, effect := playbookModelFixture(t, h)
	reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "missing-tool-ids")
	value, failure := providerOutcome(reply)
	data, readErr := os.ReadFile(path)
	if err != nil || failure != nil || objectValue(value).Get("result") != "Original missing-ID answer" || readErr != nil || string(data) != "xy" || requests.Load() != 3 {
		t.Fatal("missing IDs lost or repeated an accepted write", err, failure, string(j.Encode(reply)), string(data), readErr, requests.Load())
	}
	if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil {
		t.Fatal(err)
	}
}
