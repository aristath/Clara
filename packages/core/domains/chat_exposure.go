package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"slices"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Native chat keeps its selected schemas and discovery state. Physical MCP
// connections continue to share the existing pool with M4/M5 consumers.
type chatExposure struct {
	h                                           *Handler
	ctx                                         context.Context
	user, lease                                 string
	settings, scope, toolContext                *j.Object
	bindings, handles, states, discovered, used []any
	songyaTypes                                 *j.Object
	pinned                                      bool
	deferAcks                                   bool
	acknowledgements                            []any
}

func (h *Handler) chatMCP(ctx context.Context, user, operation string, fields *j.Object) (any, error) {
	reported := false
	for {
		value, err := h.contextProvider(ctx, user, "mcp-pool", j.New("operation", operation, "fields", fields))
		if err == nil || operation != "acquire" {
			return value, err
		}
		// Acquiring the same lease only reads/restores its pool observation.
		// A provider restart must not discard the model/tool work held in Go.
		if !reported {
			log.Printf("MCP pool observation will retry after owner recovery: %v", err)
			reported = true
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
}

func (e *chatExposure) close() error {
	_, err := e.h.chatMCP(e.h.done, e.user, "release", j.New("id", e.lease))
	return err
}

func (e *chatExposure) registry(op string, fields *j.Object) (any, error) {
	reply := e.h.toolRegistry(j.New("op", op, "user", e.user, "context", e.toolContext).Merge(fields))
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	return reply.Get("result"), nil
}

func (e *chatExposure) refresh() error {
	// Reacquiring the same identity is idempotent. If the remaining provider
	// process was replaced, this restores the lease instead of hiding all MCPs.
	if !e.pinned {
		value, err := e.h.chatMCP(e.ctx, e.user, "acquire", j.New("id", e.lease, "configs", e.settings.Get("mcpServers")))
		if err != nil {
			return err
		}
		snapshot := objectValue(value)
		e.handles, e.states = values(snapshot.Get("handles")), values(snapshot.Get("states"))
	}
	definitions, err := e.registry("definitions", nil)
	if err != nil {
		return err
	}
	catalog, err := e.registry("catalog", j.New("definitions", definitions))
	if err != nil {
		return err
	}
	byName := map[string]*j.Object{}
	for _, value := range values(catalog) {
		item := objectValue(value)
		byName[stringValue(item.Get("name"))] = item
	}
	bindings := []any{}
	for _, value := range values(definitions) {
		definition := objectValue(value)
		if definition.Get("type") != "function" {
			continue
		}
		name := stringValue(objectValue(definition.Get("function")).Get("name"))
		item := byName[name]
		if item == nil {
			return fmt.Errorf("Builtin tool catalog is missing %s", name)
		}
		bindings = append(bindings, j.New("name", name, "definition", definition, "catalog", item.Copy().Merge(j.New("descriptionSource", "clara"))))
	}
	mcp, err := e.registry("mcp-bindings", j.New("handles", e.handles, "songyaSchemas", e.songyaTypes.Get("write_schemas")))
	if err != nil {
		return err
	}
	for _, value := range values(mcp) {
		binding := objectValue(value)
		handle := objectValue(e.handles[int(contextNumber(binding.Get("handleIndex")))])
		bindings = append(bindings, binding.Copy().Merge(j.New("selectedMcp", j.New("serverName", handle.Get("name"), "rawToolName", binding.Get("rawToolName"), "handle", handle, "definition", binding.Get("definition")))))
	}
	seen := map[string]bool{}
	for _, value := range bindings {
		name := stringValue(objectValue(value).Get("name"))
		if seen[name] {
			return fmt.Errorf("Duplicate model tool name: %s", name)
		}
		seen[name] = true
	}
	e.bindings = bindings
	return nil
}

func toolDefinitionNames(definitions []any) []any {
	names := []any{}
	for _, value := range definitions {
		definition := objectValue(value)
		if definition.Get("type") == "function" {
			names = append(names, objectValue(definition.Get("function")).Get("name"))
		}
	}
	return names
}

func (e *chatExposure) policy(command string, fields *j.Object) (any, error) {
	listing := command == "discover" && fields.Get("prepare") != true
	bindings, servers, handles := []any{}, []any{}, []any{}
	for _, value := range e.bindings {
		binding := objectValue(value)
		catalog := objectValue(binding.Get("catalog"))
		if !listing {
			catalog = j.New("category", catalog.Get("category"), "source", catalog.Get("source"), "serverName", catalog.Get("serverName"))
		}
		bindings = append(bindings, j.New("name", binding.Get("name"), "catalog", catalog))
	}
	for _, value := range values(e.settings.Get("mcpServers")) {
		server, item := objectValue(value), j.New()
		for _, key := range []string{"name", "group", "title", "description"} {
			if server.Has(key) {
				item.Set(key, server.Get(key))
			}
		}
		servers = append(servers, item)
	}
	for _, value := range e.handles {
		handle := objectValue(value)
		item := j.New("name", handle.Get("name"))
		if listing {
			text := stringValue(handle.Get("instructions"))
			if handle.Get("name") == "songya" && truthy(e.songyaTypes.Get("instructions")) {
				if text != "" {
					text += "\n"
				}
				text += stringValue(e.songyaTypes.Get("instructions"))
			}
			item.Set("instructions", text)
		}
		handles = append(handles, item)
	}
	q := j.New("command", command, "userId", e.user, "scope", e.scope, "bindings", bindings, "servers", servers, "handles", handles, "discovered", e.discovered, "used", e.used, "sessionId", e.toolContext.Get("sessionId")).Merge(fields)
	if truthy(q.Get("sessionId")) {
		q.Set("directory", filepath.Join(e.h.root, "users", e.user, "chats"))
	}
	for {
		value, err := e.h.conversationState("tool-policy", q)
		var unavailable *conversations.JobStorageError
		var failed failure
		if !errors.As(err, &unavailable) && !(errors.As(err, &failed) && failed.status == 503) {
			return value, err
		}
		// Rechecking current permission facts is safe; losing their source
		// temporarily must not turn an already returned model answer into an error.
		if err := executionPause(e.ctx, 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
}

func (e *chatExposure) definitions(command string) ([]any, error) {
	if err := e.refresh(); err != nil {
		return nil, err
	}
	if command == "visible" {
		if err := e.prepareDirectTools(); err != nil {
			return nil, err
		}
	}
	projection, err := e.policy(command, nil)
	if err != nil {
		return nil, err
	}
	names := values(projection)
	result := []any{}
	if command == "visible" {
		view := objectValue(projection)
		names = values(view.Get("names"))
		definitions, err := e.registry("discovery-definitions", j.New("groups", view.Get("groups")))
		if err != nil {
			return nil, err
		}
		result = append(result, values(definitions)...)
	}
	for _, name := range names {
		for _, value := range e.bindings {
			if binding := objectValue(value); binding.Get("name") == name {
				definition := binding.Get("definition")
				result = append(result, definition)
				break
			}
		}
	}
	return result, nil
}

func (e *chatExposure) complete(called []any) error {
	value, err := e.policy("complete", j.New("called", called))
	if err != nil {
		return err
	}
	state := objectValue(value)
	e.used, e.discovered = values(state.Get("used")), values(state.Get("discovered"))
	return nil
}

func (e *chatExposure) contextGuides(visible []any) string {
	guides, seen := []string{}, map[string]bool{}
	names := toolDefinitionNames(visible)
	for _, binding := range e.bindings {
		b := objectValue(binding)
		if !slices.Contains(names, b.Get("name")) || !b.Has("selectedMcp") || settings.ToolExposureFor(settings.NormalizeToolPermissions(e.settings.Get("toolPermissions")), stringValue(b.Get("name"))) != "exposed" {
			continue
		}
		server := stringValue(objectValue(b.Get("selectedMcp")).Get("serverName"))
		if seen[server] {
			continue
		}
		seen[server] = true
		if guide := e.directToolInstructions(server); guide != "" {
			guides = append(guides, guide)
		}
	}
	return strings.Join(guides, "\n\n")
}
