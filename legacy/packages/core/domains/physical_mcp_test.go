package domains

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	mcp "github.com/aristath/go-mcp-client"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestNativeMCPClientShutdownAndExitedConsumersCannotRetirePlaybookLeases(t *testing.T) {
	var effects atomic.Int32
	backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-client-lifetimes", Version: "1"}, nil)
	backend.AddTool(&sdk.Tool{Name: "echo", InputSchema: map[string]any{"type": "object"}}, func(context.Context, *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		effects.Add(1)
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: "Original native connection"}}}, nil
	})
	endpoint := httptest.NewServer(sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil))
	t.Cleanup(endpoint.Close)
	provider := NewExecutionProvider(t.TempDir(), nil)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := provider.Close(ctx); err != nil {
			t.Error(err)
			provider.mcp.Pool.Shutdown()
		}
	})
	configs := []any{j.New("name", "controlled", "transport", "http", "url", endpoint.URL)}
	if _, err := physicalMCPQuery(t.Context(), provider.mcp, j.New("op", "acquire", "id", "native-playbook", "configs", configs)); err != nil {
		t.Fatal(err)
	}
	selected, err := physicalMCPQuery(t.Context(), provider.mcp, j.New("op", "initial", "id", "native-playbook"))
	if err != nil || selected.Has("error") || len(values(objectValue(selected.Get("value")).Get("handles"))) != 1 {
		t.Fatal("controlled native connection did not open", err)
	}
	generation := objectValue(values(objectValue(selected.Get("value")).Get("handles"))[0]).Get("generation")
	// Port the former context-provider adapter assertions against the real
	// shared pool, including its exact selected generation and stable lease ID.
	const originalLease = "original-invocation:mcp:0"
	retained, err := provider.Call(t.Context(), "contextProvider", "user-1", j.New("provider", "mcp-pool", "operation", "retain-generation", "fields", j.New("id", originalLease, "generation", generation)))
	if err != nil || len(values(objectValue(retained).Get("handles"))) != 1 || objectValue(values(objectValue(retained).Get("handles"))[0]).Get("generation") != generation {
		t.Fatal("context observation changed its selected generation", err, string(j.Encode(retained)))
	}
	if _, ok := provider.mcp.Pool.State().Leases[originalLease]; !ok {
		t.Fatal("context observation replaced its stable lease identity")
	}
	if _, err := provider.Call(t.Context(), "contextProvider", "user-1", j.New("provider", "mcp-pool", "operation", "release", "fields", j.New("id", originalLease))); err != nil {
		t.Fatal(err)
	}
	if _, ok := provider.mcp.Pool.State().Leases[originalLease]; ok {
		t.Fatal("context release retained the accepted lease")
	}
	consumer := WithConsumer(t.Context(), storage.WriterIdentity(os.Getpid()))
	for _, op := range []string{"acquire", "shutdown"} {
		if _, err := provider.Call(consumer, "mcp", "user-1", j.New("op", op, "id", "legacy-lease", "configs", configs)); err != nil {
			t.Fatal(err)
		}
	}
	if len(provider.mcp.Pool.State().Leases) != 1 {
		t.Fatal("consumer shutdown retained its own lease or retired the native one")
	}
	child := exec.Command("/bin/sh", "-c", "read ignored")
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	exited := false
	t.Cleanup(func() {
		_ = stdin.Close()
		if !exited {
			_ = child.Process.Kill()
			_ = child.Wait()
		}
	})
	childConsumer := WithConsumer(t.Context(), storage.WriterIdentity(child.Process.Pid))
	if _, err := provider.Call(childConsumer, "mcp", "user-1", j.New("op", "acquire", "id", "abandoned", "configs", configs)); err != nil {
		t.Fatal(err)
	}
	if len(provider.mcp.Pool.State().Leases) != 2 {
		t.Fatal("consumer lease was not registered")
	}
	_ = child.Process.Kill()
	_ = child.Wait()
	exited = true
	result, err := physicalMCPQuery(t.Context(), provider.mcp, j.New("op", "call", "generation", generation, "name", "echo", "args", j.New()))
	if err != nil || result.Has("error") || objectValue(result.Get("value")).Get("text") != "Original native connection" || effects.Load() != 1 {
		t.Fatal("consumer cleanup destroyed or repeated the native action", err, effects.Load())
	}
	if len(provider.mcp.Pool.State().Leases) != 1 {
		t.Fatal("exited consumer left a stranded lease")
	}
}

func nativeTestMCPPool(t *testing.T) func(context.Context, *j.Object) (any, error) {
	t.Helper()
	server := mcp.NewServer(t.Context())
	t.Cleanup(server.Pool.Shutdown)
	return func(ctx context.Context, input *j.Object) (any, error) {
		request := objectValue(input.Get("fields")).Copy()
		request.Set("op", input.Get("operation"))
		reply, err := physicalMCPQuery(ctx, server, request)
		if err != nil {
			return nil, err
		}
		if reply.Get("error") != nil {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		return reply.Get("value"), nil
	}
}

func TestPhysicalMCPPoolRetainsNativeLeaseAcrossObserverReplacement(t *testing.T) {
	var effects atomic.Int32
	backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-m45", Version: "1"}, nil)
	backend.AddTool(&sdk.Tool{Name: "echo", InputSchema: map[string]any{"type": "object"}}, func(context.Context, *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		effects.Add(1)
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: "Produced once α🐾"}}}, nil
	})
	endpoint := httptest.NewServer(sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil))
	t.Cleanup(endpoint.Close)
	server := mcp.NewServer(t.Context())
	t.Cleanup(server.Pool.Shutdown)
	first, err := physicalMCPQuery(t.Context(), server, j.New("op", "acquire", "id", "playbook:accepted", "configs", []any{j.New("name", "controlled", "transport", "http", "url", endpoint.URL)}))
	if err != nil || first.Get("error") != nil {
		t.Fatal("native lease admission failed", err, j.Encode(first))
	}
	first, err = physicalMCPQuery(t.Context(), server, j.New("op", "initial", "id", "playbook:accepted"))
	if err != nil || len(values(objectValue(first.Get("value")).Get("handles"))) != 1 {
		t.Fatal("controlled MCP discovery failed", err, j.Encode(first))
	}
	generation := objectValue(values(objectValue(first.Get("value")).Get("handles"))[0]).Get("generation")
	borrowed, err := physicalMCPQuery(t.Context(), server, j.New("op", "retain-generation", "id", "physical:accepted", "generation", generation))
	if err != nil || borrowed.Get("error") != nil {
		t.Fatal("accepted tool lost its selected generation", err, j.Encode(borrowed))
	}
	// A released lease is distinct from removing a configured server. Retire
	// the configuration while its accepted tool still owns the original lease.
	if _, err := physicalMCPQuery(t.Context(), server, j.New("op", "reconcile", "configs", []any{})); err != nil {
		t.Fatal(err)
	}
	if _, err := physicalMCPQuery(t.Context(), server, j.New("op", "release", "id", "playbook:accepted")); err != nil {
		t.Fatal(err)
	}
	// Another Core observation reuses the same physical lease and pool; it does
	// not create a second connection owner or reconstruct an application store.
	second, err := physicalMCPQuery(t.Context(), server, j.New("op", "snapshot", "id", "physical:accepted"))
	if err != nil || !j.DeepEqual(borrowed.Get("value"), second.Get("value")) {
		t.Fatal("observer replacement lost its original MCP lease", err, j.Encode(second))
	}
	result, err := physicalMCPQuery(t.Context(), server, j.New("op", "call", "generation", generation, "name", "echo", "callKey", "run:call", "args", j.New()))
	if err != nil || result.Get("error") != nil || objectValue(result.Get("value")).Get("text") != "Produced once α🐾" || effects.Load() != 1 {
		t.Fatal("original MCP session did not produce its controlled result exactly once", err, j.Encode(result), effects.Load())
	}
	if _, err := physicalMCPQuery(t.Context(), server, j.New("op", "release", "id", "physical:accepted")); err != nil {
		t.Fatal(err)
	}
	retired, err := physicalMCPQuery(t.Context(), server, j.New("op", "call", "generation", generation, "name", "echo", "args", j.New()))
	if err != nil || retired.Get("error") == nil || effects.Load() != 1 {
		t.Fatal("released generation reconnected or repeated the action", err, j.Encode(retired), effects.Load())
	}
}
