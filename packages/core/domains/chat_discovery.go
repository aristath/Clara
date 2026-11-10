package domains

import (
	"errors"
	settings "github.com/aristath/go-settings"
	"log"
	"regexp"
	"strings"
	"sync"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (e *chatExposure) discover(args *j.Object) (any, error) {
	if err := e.refresh(); err != nil {
		return nil, err
	}
	value, err := e.policy("discover", j.New("args", args, "prepare", true))
	if err != nil {
		return nil, err
	}
	prepared := objectValue(value)
	if prepared.Has("status") {
		return string(j.Encode(prepared)), nil
	}
	servers := values(prepared.Get("servers"))
	rejected := make([]bool, len(servers))
	var waiting sync.WaitGroup
	for index, value := range servers {
		server := objectValue(value)
		connected := false
		for _, handle := range e.handles {
			connected = connected || objectValue(handle).Get("name") == server.Get("name")
		}
		if connected {
			continue
		}
		waiting.Add(1)
		go func() {
			defer waiting.Done()
			_, err := e.h.chatMCP(e.ctx, e.user, "ensure", j.New("id", e.lease, "name", server.Get("name"), "timeoutMs", float64(1000)))
			rejected[index] = err != nil
		}()
	}
	waiting.Wait()
	if err := e.ctx.Err(); err != nil {
		return nil, err
	}
	if err := e.refresh(); err != nil {
		return nil, err
	}
	for _, server := range servers {
		if objectValue(server).Get("name") != "songya" {
			continue
		}
		for _, handle := range e.handles {
			if objectValue(handle).Get("name") == "songya" {
				e.loadSongyaTypes(objectValue(handle))
				if err := e.ctx.Err(); err != nil {
					return nil, err
				}
				break
			}
		}
	}
	if err := e.refresh(); err != nil {
		return nil, err
	}
	failed := []any{}
	for index, rejected := range rejected {
		if rejected {
			failed = append(failed, objectValue(servers[index]).Get("name"))
		}
	}
	value, err = e.policy("discover", j.New("group", prepared.Get("group"), "selected", servers, "states", e.states, "rejected", failed))
	if err != nil {
		return nil, err
	}
	e.discovered = []any{}
	for _, tool := range values(objectValue(value).Get("tools")) {
		e.discovered = append(e.discovered, objectValue(tool).Get("name"))
	}
	return string(j.Encode(value)), nil
}

func (e *chatExposure) loadSongyaTypes(handle *j.Object) {
	value, err := e.h.chatMCP(e.ctx, e.user, "types", j.New("handle", handle))
	result := objectValue(value)
	data := objectValue(objectValue(result.Get("structuredContent")).Get("data"))
	if err == nil && result.Get("isError") == true {
		err = errors.New(stringValue(result.Get("text")))
	}
	_, instructionsString := data.Get("instructions").(string)
	if err == nil && (data.Get("user") != e.user || !instructionsString || !truthy(data.Get("write_schemas"))) {
		err = errors.New("Songya did not return type settings for the selected user")
	}
	if err != nil {
		e.songyaTypes = j.New("instructions", "Type settings could not be read. Omit type, keep other users' classifications unchanged, and report this issue: "+err.Error(), "write_schemas", j.New())
	} else {
		e.songyaTypes = data
	}
}

func (e *chatExposure) binding(name string) *j.Object {
	for _, value := range e.bindings {
		binding := objectValue(value)
		if binding.Get("name") == name {
			return binding
		}
	}
	return nil
}

func (e *chatExposure) connectTool(name string) error {
	if !strings.HasPrefix(name, "mcp__") {
		return nil
	}
	for _, value := range values(e.settings.Get("mcpServers")) {
		server := objectValue(value)
		prefix := "mcp__" + chatMCPServerName.ReplaceAllString(stringValue(server.Get("name")), "_") + "__"
		if !strings.HasPrefix(name, prefix) {
			continue
		}
		if _, err := e.h.chatMCP(e.ctx, e.user, "ensure", j.New("id", e.lease, "name", server.Get("name"), "wait", true)); err != nil {
			return err
		}
		if err := e.refresh(); err != nil {
			return err
		}
	}
	return nil
}

var chatMCPServerName = regexp.MustCompile(`[^a-zA-Z0-9_-]`)

func (e *chatExposure) prepareDirectTools() error {
	if e.scope == nil {
		return nil
	}
	profile := stringValue(e.scope.Get("profile"))
	permission := objectValue(objectValue(settings.NormalizeToolPermissions(e.settings.Get("toolPermissions")).Get("profiles")).Get(profile))
	requested := []any{}
	exposure := objectValue(permission.Get("exposure"))
	for _, name := range exposure.Keys() {
		if exposure.Get(name) == "exposed" && strings.HasPrefix(name, "mcp__") {
			requested = append(requested, name)
		}
	}
	if len(requested) == 0 {
		return nil
	}
	allowed, err := e.policy("permitted", j.New("names", requested))
	if err != nil {
		return err
	}
	configs := values(e.settings.Get("mcpServers"))
	if e.pinned {
		configs = nil // Prepare the original handles without selecting a new connection.
	}
	selected := map[string]bool{}
	for _, value := range values(allowed) {
		name := stringValue(value)
		if server := stringValue(objectValue(e.binding(name).Get("selectedMcp")).Get("serverName")); server != "" {
			selected[server] = true
		}
		for _, v := range configs {
			server := objectValue(v)
			prefix := "mcp__" + chatMCPServerName.ReplaceAllString(stringValue(server.Get("name")), "_") + "__"
			if strings.HasPrefix(name, prefix) {
				selected[stringValue(server.Get("name"))] = true
			}
		}
	}
	for _, config := range configs {
		server := stringValue(objectValue(config).Get("name"))
		if !selected[server] {
			continue
		}
		connected := false
		for _, v := range e.handles {
			connected = connected || objectValue(v).Get("name") == server
		}
		if !connected {
			if _, err := e.h.chatMCP(e.ctx, e.user, "ensure", j.New("id", e.lease, "name", server, "timeoutMs", float64(1000))); err != nil {
				if e.ctx.Err() != nil {
					return e.ctx.Err()
				}
				log.Printf("Direct MCP tools for %s unavailable: %v", server, err)
			}
		}
	}
	if err := e.refresh(); err != nil {
		return err
	}
	if selected["songya"] && e.songyaTypes == nil {
		for _, v := range e.handles {
			if handle := objectValue(v); handle.Get("name") == "songya" {
				e.loadSongyaTypes(handle)
				break
			}
		}
		if err := e.ctx.Err(); err != nil {
			return err
		}
		if err := e.refresh(); err != nil {
			return err
		}
	}
	return nil
}

func (e *chatExposure) directToolInstructions(server string) string {
	guide := ""
	for _, v := range e.handles {
		if handle := objectValue(v); handle.Get("name") == server {
			guide = stringValue(handle.Get("instructions"))
			break
		}
	}
	if server == "songya" && truthy(e.songyaTypes.Get("instructions")) {
		if guide != "" {
			guide += "\n"
		}
		guide += stringValue(e.songyaTypes.Get("instructions"))
	}
	return guide
}
