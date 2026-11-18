package domains

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeForegroundRebudgetsToolsConnectedAfterPreparation(t *testing.T) {
	for _, mode := range []string{"after-context", "during-preflight"} {
		t.Run(mode, func(t *testing.T) {
			var mu sync.Mutex
			requests := []any{}
			h := nativeQueueFixture(t, func(w http.ResponseWriter, _ *http.Request, input *j.Object) {
				mu.Lock()
				requests = append(requests, j.Clone(input))
				mu.Unlock()
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Ready.\"}}]}\n\ndata: [DONE]\n\n")
			})
			settings := objectValue(h.setting("user-1", "load-device", nil).Get("result"))
			settings.Set("mcpServers", []any{j.New("name", "fixture", "command", "controlled", "group", "common")})
			if reply := h.setting("user-1", "save-device", settings); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			original := h.effect
			prepared, acquisitions := false, 0
			h.effect = func(ctx context.Context, action, user string, args any) (any, error) {
				q := objectValue(args)
				if action == "contextProvider" && q.Get("provider") == "mcp-pool" && q.Get("operation") == "acquire" {
					if prepared {
						acquisitions++
					}
					handles := []any{}
					if prepared && (mode == "after-context" || acquisitions >= 2) {
						handles = append(handles, j.New("name", "fixture", "tools", []any{j.New("name", "probe", "description", strings.Repeat("Connected schema ", 100), "inputSchema", j.New("type", "object", "properties", j.New("query", j.New("type", "string"))))}))
					}
					return j.New("handles", handles, "states", []any{}), nil
				}
				return original(ctx, action, user, args)
			}
			ctx := context.Background()
			fields := j.New("directory", filepath.Join(h.root, "users/user-1/chats"), "sessionId", "chat", "userId", "user-1", "name", "MCP arrival", "now", float64(1000))
			if _, err := h.conversationState("mutation", fields.Copy().Merge(j.New("command", "create"))); err != nil {
				t.Fatal(err)
			}
			if err := h.liveRuns.BindHost(ctx, "native-mcp-test"); err != nil {
				t.Fatal(err)
			}
			if reply := h.liveRuns.Call(ctx, fields.Copy().Merge(j.New("command", "create", "id", "mcp-run", "executionHost", "native-mcp-test"))); reply.Has("error") {
				t.Fatal(string(j.Encode(reply)))
			}
			c, err := h.prepareChatContext(ctx, "user-1", j.New("sessionId", "chat", "messages", []any{}), "mcp-lease")
			if err != nil {
				t.Fatal(err)
			}
			defer c.exposure.close()
			// A selected tool can temporarily disappear with its connection.
			// Selection stays native; the pool only reports its current schemas.
			c.exposure.discovered = []any{"mcp__fixture__probe"}
			prepared = true
			f := &chatForeground{c: c, id: "mcp-run", host: "native-mcp-test"}
			if err := f.execute(); err != nil {
				t.Fatal(err)
			}
			if _, err := f.live("finish", j.New("status", "done")); err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(requests) != 1 || !strings.Contains(string(j.Encode(objectValue(requests[0]).Get("tools"))), "mcp__fixture__probe") || !j.DeepEqual(f.tools, objectValue(requests[0]).Get("tools")) {
				t.Fatal("connected schemas did not reach the budgeted provider request", string(j.Encode(requests)), f.tools)
			}
		})
	}
}
