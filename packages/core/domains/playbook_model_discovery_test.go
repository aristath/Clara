package domains

import (
	"fmt"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Port the real TS loop's discover -> malformed arguments -> repaired call
// sequence. The actual native model, discovery, admission and receipts run.
func TestNativePlaybookModelRetainsDiscoveredFamilyThroughArgumentRepair(t *testing.T) {
	var mu sync.Mutex
	requests := []*j.Object{}
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		mu.Lock()
		requests = append(requests, objectValue(j.Clone(input)))
		turn := len(requests)
		mu.Unlock()
		calls := []*j.Object{
			j.New("name", "tools_list", "arguments", `{"group":"mcp:search"}`),
			j.New("name", "mcp__search__find_nebulas", "arguments", "{"),
			j.New("name", "mcp__search__find_nebulas", "arguments", `{"query":"Orion"}`),
		}
		delta := j.New("content", "Done.")
		if turn <= len(calls) {
			delta = j.New("tool_calls", []any{j.New("index", 0, "id", fmt.Sprintf("call-%d", turn), "function", calls[turn-1])})
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", j.Encode(j.New("choices", []any{j.New("index", 0, "delta", delta)})))
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	// The predecessor supplied no permission scope. Match that base exposure
	// while using the native API's explicit profile: contextual quick tools were
	// absent from the original fixture, so exclude them here too.
	objectValue(effect.Get("scope")).Set("profile", "chat")
	objectValue(effect.Get("context")).Set("profile", "chat")
	objectValue(job.Get("owner")).Set("profile", "chat")
	objectValue(objectValue(effect.Get("scope")).Get("settings")).Set("toolPermissions", j.New("profiles", j.New("chat", j.New("default", "allow", "tools", j.New("presence_write", "deny", "display_status", "deny", "display_set", "deny", "display_attention", "deny")))))
	handle := j.New("name", "search", "generation", "original-generation", "tools", []any{
		j.New("name", "find_nebulas", "description", "Find telescope nebulas", "inputSchema", j.New("type", "object", "properties", j.New("query", j.New("type", "string")))),
		j.New("name", "delete_nebulas", "description", "Delete telescope nebulas", "inputSchema", j.New("type", "object", "properties", j.New())),
	})
	objectValue(objectValue(effect.Get("context")).Get("agentRuntime")).Set("mcpHandles", []any{handle})
	var calls atomic.Int32
	nativePlaybookMCPTransport(h, "queue-provider", []any{handle}, func(effect *j.Object) (any, error) {
		selected := objectValue(effect.Get("selectedMcp"))
		if selected.Get("serverName") != "search" || selected.Get("rawToolName") != "find_nebulas" || !j.DeepEqual(selected.Get("handle"), handle) {
			return nil, fmt.Errorf("selected MCP changed: %s", j.Encode(effect))
		}
		switch effect.Get("kind") {
		case "mcp-connect":
			return handle, nil
		case "mcp-call":
			calls.Add(1)
			if !j.DeepEqual(effect.Get("args"), j.New("query", "Orion")) {
				t.Error("repaired MCP arguments changed", j.Encode(effect))
			}
			return j.New("text", "Orion", "isError", false, "images", []any{}), nil
		default:
			return nil, fmt.Errorf("unexpected effect: %s", j.Encode(effect))
		}
	})
	reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "discovery-argument-repair")
	if err != nil || reply.Get("failure") != nil || objectValue(reply.Get("value")).Get("result") != "Done." || calls.Load() != 1 {
		t.Fatal("model discovery failed or dispatched malformed arguments", err, calls.Load(), j.Encode(reply))
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 4 {
		t.Fatal("model rounds changed", len(requests))
	}
	want := []any{"tools_list", "generate_image", "edit_image", "mcp__search__find_nebulas", "mcp__search__delete_nebulas"}
	for _, request := range requests[1:] {
		if names := toolDefinitionNames(values(request.Get("tools"))); !reflect.DeepEqual(names, want) {
			t.Fatal("argument repair lost the discovered family", names, want)
		}
	}
	if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil {
		t.Fatal(err)
	}
}

func TestNativePlaybookModelBoundsDurableMCPOutputBeforeItsNextRequest(t *testing.T) {
	huge := strings.Repeat("x", 3_000_000)
	var requests, calls atomic.Int32
	h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
		w.Header().Set("Content-Type", "text/event-stream")
		if requests.Add(1) == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"large-result\",\"function\":{\"name\":\"mcp__large__read\",\"arguments\":\"{}\"}}]}}]}\n\ndata: [DONE]\n\n")
			return
		}
		wire := string(j.Encode(input.Get("messages")))
		observations := []any{}
		for _, value := range values(input.Get("messages")) {
			if objectValue(value).Get("role") != "system" {
				observations = append(observations, value)
			}
		}
		if strings.Contains(wire, huge) || !strings.Contains(wire, "read_tool_result(result_id=") || strings.Contains(wire, "job:") || len(j.Encode(observations)) >= 12000 || input.Get("max_tokens") != float64(16000) {
			t.Error("MCP output escaped its durable/result budget", len(j.Encode(observations)), input.Get("max_tokens"))
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Done.\"}}]}\n\ndata: [DONE]\n\n")
	})
	x, job, frame, effect := playbookModelFixture(t, h)
	fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "bounded-result", "userId", "user-1", "name", "Bounded result", "now", float64(1000), "command", "create")
	if _, err := h.conversationState("mutation", fields); err != nil {
		t.Fatal(err)
	}
	objectValue(job.Get("owner")).Set("sessionId", "bounded-result")
	toolContext := objectValue(effect.Get("context"))
	toolContext.Set("sessionId", "bounded-result")
	runtime := objectValue(toolContext.Get("agentRuntime"))
	// An unlisted provider model uses the predecessor's 64K default.
	runtime.Set("model", "legacy-64k-model")
	handle := j.New("name", "large", "generation", "original-generation", "tools", []any{j.New("name", "read", "inputSchema", j.New("type", "object", "properties", j.New()))})
	runtime.Set("mcpHandles", []any{handle})
	nativePlaybookMCPTransport(h, "queue-provider", []any{handle}, func(effect *j.Object) (any, error) {
		if effect.Get("kind") == "mcp-connect" {
			return handle, nil
		}
		if effect.Get("kind") != "mcp-call" {
			return nil, fmt.Errorf("unexpected physical effect: %s", j.Encode(effect))
		}
		calls.Add(1)
		return j.New("text", huge, "isError", false, "images", []any{}), nil
	})
	reply, err := x.nativePlaybookAgent(t.Context(), job, frame, effect, "bounded-mcp-output")
	if err != nil || reply.Get("failure") != nil || objectValue(reply.Get("value")).Get("result") != "Done." || requests.Load() != 2 || calls.Load() != 1 {
		t.Fatal("durable MCP result failed or repeated its effect", err, requests.Load(), calls.Load())
	}
	if err := x.releasePlaybookAgent(t.Context(), "user-1", frame); err != nil {
		t.Fatal(err)
	}
}
