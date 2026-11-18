package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"

	mcp "github.com/aristath/go-mcp-client"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func (h *Handler) expandedSettings(user string) (*j.Object, error) {
	loaded := h.setting(user, "load", nil)
	if loaded.Has("error") {
		return nil, errors.New(stringValue(loaded.Get("error")))
	}
	return h.expandSettings(user, loaded.Get("result"))
}

func (h *Handler) expandSettings(user string, value any) (*j.Object, error) {
	reply := workspace.Expand(j.New("op", "expandSettings", "value", value, "root", h.root, "home", filepath.Dir(h.root), "workspace", filepath.Join(h.root, "users", user), "playbooks", filepath.Join(h.root, "playbooks")))
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return objectValue(reply.Get("result")), nil
}

// A read owns its temporary lease inside the actual connection owner, so losing
// the Core reply cannot leave another process responsible for releasing it.
func (p *ExecutionProvider) inspectMCP(ctx context.Context, q *j.Object) (any, error) {
	var configs []mcp.Config
	if err := decode(q.Get("configs"), &configs); err != nil {
		return nil, err
	}
	id := "inspection:" + uuid()
	p.mcp.Pool.Acquire(id, configs)
	defer p.mcp.Pool.Release(id)
	p.mcp.Pool.Initial(ctx, id)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	snapshot := p.mcp.Pool.Snapshot(id)
	connected := []any{}
	for _, handle := range snapshot.Handles {
		connected = append(connected, j.New("name", handle.Name, "tools", len(handle.Tools)))
	}
	return wireObject(map[string]any{"result": map[string]any{"connected": connected, "servers": snapshot.States, "handles": snapshot.Handles}}), nil
}

func (h *Handler) reconcileMCP(ctx context.Context, user string, configs any) error {
	expanded, err := h.expandSettings(user, j.New("mcpServers", configs))
	if err != nil {
		return err
	}
	_, err = h.chatMCP(ctx, user, "reconcile", j.New("configs", expanded.Get("mcpServers")))
	return err
}

// Initialize the native sampler and connection pool independently of Node's
// startup. Their current readers can retry a temporarily unavailable source.
func (h *Handler) StartObservability() {
	h.StartHeartbeat()
	h.startService(func(ctx context.Context) {
		if err := h.restoreObservations(ctx); err != nil {
			log.Printf("Application clients will retry on demand: %v", err)
			return
		}
		config, err := h.telemetryConfig()
		if err == nil {
			_, err = h.telemetry.Call("start", "", config)
		}
		if err != nil {
			log.Printf("Host telemetry initialization will retry on demand: %v", err)
		}
		// Serialize this initial snapshot with public and recovered editors so a
		// delayed startup cannot restore MCP settings older than a completed save.
		h.deviceEdits.Lock()
		defer h.deviceEdits.Unlock()
		loaded := h.setting(h.defaultUser, "load-device", nil)
		if loaded.Has("error") {
			log.Printf("MCP settings unavailable: %s", stringValue(loaded.Get("error")))
			return
		}
		if err := h.reconcileMCP(ctx, h.defaultUser, objectValue(loaded.Get("result")).Get("mcpServers")); err != nil {
			log.Printf("MCP initialization will retry on demand: %v", err)
		}
	})
}
