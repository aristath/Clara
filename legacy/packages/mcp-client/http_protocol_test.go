package mcpclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// Exercise the actual external protocol independently of retired command frames.
func TestStreamableHTTPKeepsNegotiatedListenerAndNeverReplaysUncertainCalls(t *testing.T) {
	for _, mode := range []string{"success", "lost-reply", "protocol-error", "http-failure"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			backend := sdk.NewServer(&sdk.Implementation{Name: "controlled-mcp", Version: "1"}, nil)
			backend.AddTool(&sdk.Tool{Name: "echo", InputSchema: map[string]any{"type": "object"}}, func(context.Context, *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
				return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: "Received α🐾"}}}, nil
			})
			protocol := sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return backend }, nil)
			gets := make(chan http.Header, 8)
			var calls atomic.Int32
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet {
					select {
					case gets <- r.Header.Clone():
					default:
					}
				}
				if r.Method == http.MethodPost {
					data, err := io.ReadAll(r.Body)
					if err != nil {
						t.Error(err)
						return
					}
					r.Body = io.NopCloser(bytes.NewReader(data))
					var input struct {
						Method string
						ID     json.RawMessage
					}
					if err = json.Unmarshal(data, &input); err != nil {
						t.Error(err)
						return
					}
					if input.Method == "tools/call" {
						calls.Add(1)
						switch mode {
						case "lost-reply":
							connection, _, err := w.(http.Hijacker).Hijack()
							if err != nil {
								t.Error(err)
								return
							}
							_ = connection.Close()
							return
						case "protocol-error":
							w.Header().Set("Content-Type", "application/json")
							fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"error":{"code":-32603,"message":"Controlled protocol error"}}`, input.ID)
							return
						case "http-failure":
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(500)
							fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"Not successful"}]}}`, input.ID)
							return
						}
					}
				}
				protocol.ServeHTTP(w, r)
			}))
			t.Cleanup(func() { endpoint.CloseClientConnections(); endpoint.Close() })
			pool := NewPool(ctx)
			t.Cleanup(pool.Shutdown)
			pool.Acquire("browser", []Config{{Name: "controlled", Transport: "http", URL: endpoint.URL, Headers: map[string]string{"X-Fixture": "configured"}}})
			pool.Initial(ctx, "browser")
			handles := pool.Snapshot("browser").Handles
			if len(handles) != 1 {
				t.Fatal("Native protocol discovery failed", pool.Snapshot("browser"))
			}
			select {
			case headers := <-gets:
				if headers.Get("Mcp-Protocol-Version") != "2025-11-25" || headers.Get("Mcp-Session-Id") == "" || headers.Get("X-Fixture") != "configured" {
					t.Fatal("Standalone listener lost negotiated session or headers", headers)
				}
			case <-ctx.Done():
				t.Fatal("Native protocol did not establish its standalone listener")
			}
			result, err := pool.Call(ctx, handles[0].Generation, "echo", json.RawMessage(`{}`))
			if mode == "success" {
				if err != nil || result.Text != "Received α🐾" {
					t.Fatal("Native HTTP result changed", result, err)
				}
			} else {
				var failure *callFailure
				if !errors.As(err, &failure) || failure.uncertain != (mode != "protocol-error") {
					t.Fatal("Protocol failure lost definitive/uncertain distinction", err)
				}
				if mode == "protocol-error" && !strings.Contains(err.Error(), "Controlled protocol error") {
					t.Fatal(err)
				}
			}
			// Reconnection may restore discovery, but must never repeat a tool request.
			if calls.Load() != 1 {
				t.Fatal("External call was replayed", calls.Load())
			}
		})
	}
}
