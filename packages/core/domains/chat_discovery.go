package domains

import (
	"errors"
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
