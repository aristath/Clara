package mcpclient

import (
	"context"
	"encoding/json"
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

	storage "github.com/aristath/go-storage"
)

func TestAdapterDiscoveryToleratesIncompleteMetadata(t *testing.T) {
	for _, payload := range []string{`{"tools":[null,{"name":"good","description":3},{"name":"named","description":"","inputSchema":{"type":"object"}},{"name":7}]}`, `{"tools":"unavailable metadata"}`, `null`} {
		t.Run(payload, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, payload) }))
			defer server.Close()
			handle, err := adapterConnect(context.Background(), Config{Name: "fixture", URL: server.URL})
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(payload, `"good"`) {
				if len(handle.Tools) != 2 || handle.Tools[0].Name != "good" || handle.Tools[0].Description != nil || handle.Tools[1].Description == nil {
					t.Fatalf("Usable tools lost: %+v", handle.Tools)
				}
			} else if len(handle.Tools) != 0 {
				t.Fatalf("Invented tools: %+v", handle.Tools)
			}
		})
	}
}
func TestHTTPFallbackAndHeaderRestrictions(t *testing.T) {
	var adapters atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/tools" {
			adapters.Add(1)
			fmt.Fprint(w, `{"tools":[]}`)
			return
		}
		http.Error(w, "Unsupported endpoint", http.StatusNotFound)
	}))
	defer server.Close()
	config := Config{Name: "fixture", Transport: "http", URL: server.URL + "/mcp", Headers: map[string]string{"Authorization": "Bearer fixture-credential"}}
	_, _, err := dial(context.Background(), config)
	if err == nil || adapters.Load() != 0 {
		t.Fatalf("Authenticated SDK failure fell through to adapter: %v %d", err, adapters.Load())
	}
	config.Headers = nil
	session, handle, err := dial(context.Background(), config)
	if err != nil || session != nil || handle.Transport != "http-adapter" || adapters.Load() != 1 {
		t.Fatalf("Headerless adapter fallback failed: %+v %v", handle, err)
	}
}
func TestConfiguredHeadersStayOnTheirOrigin(t *testing.T) {
	var reached atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached.Store(true)
		if r.Header.Get("Authorization") != "" || r.Header.Get("X-Private") != "" {
			t.Error("Configured credentials crossed an origin redirect")
		}
		fmt.Fprint(w, `{"tools":[]}`)
	}))
	defer target.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture-credential" || r.Header.Get("X-Private") != "fixture-private" {
			t.Error("Configured origin did not receive saved headers")
		}
		http.Redirect(w, r, target.URL+"/tools", http.StatusTemporaryRedirect)
	}))
	defer origin.Close()
	_, err := adapterConnect(context.Background(), Config{Name: "fixture", URL: origin.URL, Headers: map[string]string{"Authorization": "Bearer fixture-credential", "X-Private": "fixture-private"}})
	if err != nil {
		t.Fatal(err)
	}
	if !reached.Load() {
		t.Fatal("Fixture redirect was not followed")
	}
}
func TestChildEnvironmentAndCommandLookup(t *testing.T) {
	t.Setenv("CLARA_PRIVATE_TEST", "parent-private")
	t.Setenv("SHELL", "() { unwanted function; }")
	dir := t.TempDir()
	config, _ := fixtureConfig(t, "fixture")
	if err := storage.Symlink(config.Command, filepath.Join(dir, "fixture-node")); err != nil {
		t.Fatal(err)
	}
	config.Command = "fixture-node"
	config.Env = map[string]string{"PATH": dir, "CLARA_MCP_TEST": "explicit-value"}
	command, err := childCommand(config)
	if err != nil {
		t.Fatal(err)
	}
	if command.Path != filepath.Join(dir, "fixture-node") {
		t.Fatalf("Configured child PATH ignored: %s", command.Path)
	}
	environment := strings.Join(command.Env, "\n")
	if strings.Contains(environment, "parent-private") || strings.Contains(environment, "unwanted function") {
		t.Fatal("Parent-only environment leaked to MCP child")
	}
	if !strings.Contains(environment, "CLARA_MCP_TEST=explicit-value") || !strings.Contains(environment, "HOME="+os.Getenv("HOME")) {
		t.Fatal("Explicit inputs or SDK safe environment were lost")
	}
}
func TestCallDiagnosticsRedactConfiguredSecrets(t *testing.T) {
	config := Config{URL: "https://fixture.test/mcp?token=url-secret", Headers: map[string]string{"Authorization": "Bearer header-secret"}, Env: map[string]string{"TOKEN": "child-secret"}}
	cause := errors.New("401 https://fixture.test/mcp?token=url-secret Bearer header-secret child-secret")
	err := failedCall(config, cause)
	for _, value := range []string{"url-secret", "header-secret", "child-secret"} {
		if strings.Contains(err.Error(), value) {
			t.Fatal("Credential remained in diagnostic")
		}
	}
	if !errors.Is(err, cause) || failureReason(err) != "authentication_failed" {
		t.Fatal("Redaction lost the failure cause")
	}
}

func TestEndpointDoesNotTrimCredentialsFromQuery(t *testing.T) {
	endpointURL := "https://fixture.test/mcp?token=fixture-secret/"
	got, err := endpoint(endpointURL)
	if err != nil || got != endpointURL {
		t.Fatal("Endpoint normalization changed the query", got, err)
	}
	if normalized, err := endpoint("  " + endpointURL + "  "); err != nil || normalized != endpointURL {
		t.Fatal("URL whitespace was rejected", normalized, err)
	}
}
func TestCancelledCallDoesNotCloseAnotherCallersConnection(t *testing.T) {
	pool, ctx, _, log := fixturePool(t)
	handle := pool.Snapshot("lease").Handles[0]
	callCtx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() {
		_, err := pool.Call(callCtx, handle.Generation, "delay", json.RawMessage(`{"ms":5000}`))
		done <- err
	}()
	deadline := time.After(5 * time.Second)
	for {
		if data, err := storage.ReadFile(log); err == nil && len(data) > 0 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("Fixture call was not dispatched")
		case <-time.After(10 * time.Millisecond):
		}
	}
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("Cancellation lost: %v", err)
	}
	if pool.Snapshot("lease").Handles[0] != handle {
		t.Fatal("Caller cancellation closed a shared connection")
	}
	if result, err := pool.Call(ctx, handle.Generation, "echo", json.RawMessage(`{"limit":3}`)); err != nil || result.Text != `{"limit":3}` {
		t.Fatalf("Other caller failed: %+v %v", result, err)
	}
}

func TestDiscoveryPreservesServerInstructions(t *testing.T) {
	pool, _, _, _ := fixturePool(t)
	handle := pool.Snapshot("lease").Handles[0]
	if handle.Instructions != "Use echo to inspect normalized arguments." {
		t.Fatalf("Server instructions lost at the transport boundary: %+v", handle)
	}
}
