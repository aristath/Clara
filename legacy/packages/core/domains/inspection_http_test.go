package domains

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestNativeInspectionUsesOneMCPPoolAndNeverCallsLegacyWeatherOrDiagnostics(t *testing.T) {
	var calls atomic.Int32
	backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-weather", Version: "1"}, nil)
	backend.AddTool(&sdk.Tool{Name: "get_weather_details", Description: "Current weather", InputSchema: map[string]any{"type": "object"}}, func(ctx context.Context, request *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		calls.Add(1)
		value, err := j.Decode(request.Params.Arguments)
		if err != nil || !j.DeepEqual(value, j.New("city", "Corinth", "include_forecast", false)) {
			t.Errorf("Installed weather schema changed: %s", request.Params.Arguments)
		}
		data := j.New("time", time.Now().UTC().Format(time.RFC3339), "temperature_c", 14, "weather_description", "overcast")
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: string(j.Encode(data))}}}, nil
	})
	endpoint := httptest.NewServer(sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil))
	defer endpoint.Close()
	root := t.TempDir()
	provider := NewExecutionProvider(root, func(context.Context, string, string, any) (any, error) {
		t.Error("Native inspection fell through to Node")
		return nil, nil
	})
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
		}
	}()
	configs := []any{j.New("name", "weather", "transport", "http", "url", endpoint.URL)}
	// Keep the original chat lease, and verify inspection cannot replace it.
	_, err := physicalMCPQuery(t.Context(), provider.mcp, j.New("op", "acquire", "id", "original-chat", "configs", configs))
	if err != nil {
		t.Fatal(err)
	}
	selected, err := physicalMCPQuery(t.Context(), provider.mcp, j.New("op", "initial", "id", "original-chat"))
	if err != nil {
		t.Fatal(err)
	}
	handles := values(objectValue(selected.Get("value")).Get("handles"))
	if len(handles) != 1 {
		t.Fatal(selected)
	}
	for range 2 {
		line, err := provider.Call(t.Context(), "contextProvider", "user-1", j.New("provider", "weather", "handle", handles[0]))
		if err != nil || line != "14°C, overcast" {
			t.Fatal(line, err, "requests", calls.Load(), "handle", string(j.Encode(handles[0])))
		}
	}
	if calls.Load() != 1 {
		t.Fatal("Native weather did not reuse its generation cache", calls.Load())
	}
	app, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	h := New(root, app, "user-1", func(ctx context.Context, action, user string, args any) (any, error) {
		return provider.Call(ctx, action, user, args)
	})
	defer h.Close()
	if saved := h.setting("user-1", "save-device", j.New("mcpServers", configs)); saved.Has("error") {
		t.Fatal(saved)
	}
	response := httptest.NewRecorder()
	if !h.Serve(response, httptest.NewRequest("GET", "/api/tools", nil), "user-1", false) || response.Code != 200 {
		t.Fatal("Native catalog failed", response.Code, response.Body.String())
	}
	decoded, err := j.Decode(response.Body.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	catalog := objectValue(decoded)
	if objectValue(catalog.Get("mcp")).Get("ok") != true || len(values(catalog.Get("profiles"))) != 4 {
		t.Fatal(catalog)
	}
	found := false
	for _, value := range values(catalog.Get("tools")) {
		tool := objectValue(value)
		if tool.Get("serverName") == "weather" && tool.Get("name") == "mcp__weather__get_weather_details" {
			found = true
		}
	}
	if !found {
		t.Fatal("Current native MCP capability missing from public catalog")
	}
	failed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "controlled provider outage", 503) }))
	defer failed.Close()
	partial := append(append([]any{}, configs...), j.New("name", "offline", "transport", "http", "url", failed.URL))
	if saved := h.setting("user-1", "save-device", j.New("mcpServers", partial)); saved.Has("error") {
		t.Fatal(saved)
	}
	response = httptest.NewRecorder()
	h.Serve(response, httptest.NewRequest("GET", "/api/tools", nil), "user-1", false)
	decoded, err = j.Decode(response.Body.Bytes())
	if err != nil || response.Code != 200 || objectValue(objectValue(decoded).Get("mcp")).Get("ok") != false || !strings.Contains(stringValue(objectValue(objectValue(decoded).Get("mcp")).Get("error")), "offline:") || len(values(objectValue(decoded).Get("tools"))) != len(values(catalog.Get("tools"))) {
		t.Fatal("One failed provider discarded usable tools", response.Code, response.Body.String(), err)
	}
	leases := provider.mcp.Pool.State().Leases
	if len(leases) != 1 || leases["original-chat"] == nil {
		t.Fatal("Inspection leaked or replaced a live lease", leases)
	}
}

func TestNativeDebugActivityKeepsAuthoritativeFieldsLimitsAndPowerValidation(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	defer h.Close()
	request := func(path, input, user string) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		if !h.Serve(response, httptest.NewRequest("POST", path, strings.NewReader(input)), user, false) {
			t.Fatal("Native route was forwarded", path)
		}
		return response
	}
	response := request("/api/activity/test", `{"type":"llm.token","channel":"content","count":3,"scope":"external","runId":"wrong"}`, "user-1")
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	rows := h.activity.recent("user-1", 0)
	if len(rows) != 3 {
		t.Fatal("Bounded debug publication changed", len(rows))
	}
	for _, value := range rows {
		event := objectValue(objectValue(value).Get("event"))
		if event.Get("scope") != "debug" || event.Get("runId") != "debug-activity" || event.Get("debug") != true || event.Get("channel") != "content" {
			t.Fatal(event)
		}
	}
	for _, input := range []string{`{"count":"many"}`, `{"type":3}`, `{"text":false}`, `[]`} {
		if r := request("/api/activity/test", input, "user-1"); r.Code != 400 {
			t.Fatal(input, r.Code, r.Body.String())
		}
	}
	if len(h.activity.recent("user-1", 0)) != 3 {
		t.Fatal("Rejected input published activity")
	}
	if r := request("/api/activity/test", `{}`, ""); r.Code != 401 {
		t.Fatal("Anonymous activity accepted", r.Code)
	}
	for _, input := range []string{`{"turbo":"yes"}`, `{}`, `invalid`} {
		response := request("/api/system/gpu-power", input, "user-1")
		if response.Code != 400 || response.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("Invalid power request reached hardware", response.Code, response.Body.String())
		}
	}
	// Whitespace-only optional bodies retain the existing single-event default.
	if r := request("/api/activity/test", " \n ", "user-1"); r.Code != 200 {
		t.Fatal(r.Code, r.Body.String())
	}
	if len(h.activity.recent("user-1", 0)) != 4 {
		t.Fatal("Optional body lost its default event")
	}
}

func TestMCPReconciliationUsesTheSameExpandedConfigurationAsNativeCallers(t *testing.T) {
	var reconciled any
	h := settingsApplication(t, func(_ context.Context, action, _ string, args any) (any, error) {
		q := objectValue(args)
		if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "reconcile" {
			reconciled = objectValue(q.Get("fields")).Get("configs")
		}
		return nil, nil
	})
	configs := []any{j.New("name", "songya", "command", "~/.local/bin/songya-mcp", "args", []any{"--store", "~/.clara/memory"})}
	before := string(j.Encode(configs))
	if err := h.reconcileMCP(t.Context(), "user-1", configs); err != nil {
		t.Fatal(err)
	}
	expanded, err := h.expandSettings("user-1", j.New("mcpServers", configs))
	if err != nil || !j.DeepEqual(reconciled, expanded.Get("mcpServers")) || strings.Contains(string(j.Encode(reconciled)), "~") || string(j.Encode(configs)) != before {
		t.Fatal("Reconciliation bypassed path ownership or mutated persisted inputs", reconciled, err)
	}
}
