package domains

import (
	"crypto/sha256"
	"fmt"
	"strconv"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func canonicalMCPToolName(server, tool string, forceHash bool) string {
	raw := "mcp__" + server + "__" + tool
	var normalized strings.Builder
	for _, unit := range j.CodeUnits(raw) {
		if unit >= 'a' && unit <= 'z' || unit >= 'A' && unit <= 'Z' || unit >= '0' && unit <= '9' || unit == '_' || unit == '-' {
			normalized.WriteByte(byte(unit))
		} else {
			normalized.WriteByte('_')
		}
	}
	name := normalized.String()
	if !forceHash && !strings.Contains(server, "__") && !strings.Contains(tool, "__") && name == raw && len(name) <= 64 {
		return name
	}
	hash := sha256.Sum256([]byte(j.UTF8(server + "\x00" + tool)))
	suffix := fmt.Sprintf("__%x", hash[:4])
	if len(name) > 64-len(suffix) {
		name = name[:64-len(suffix)]
	}
	return name + suffix
}

// Return the original handle's index so the application keeps its live lease
// object; registry presentation never replaces a connection or owns its lifetime.
func (h *Handler) mcpBindings(handles []any, namesOnly bool) ([]any, error) {
	type entry struct {
		index  int
		server string
		tool   *j.Object
		name   string
	}
	entries := []entry{}
	counts := map[string]int{}
	for index, value := range handles {
		handle := objectValue(value)
		server := stringValue(handle.Get("name"))
		for _, value := range values(handle.Get("tools")) {
			tool := objectValue(value)
			name := canonicalMCPToolName(server, stringValue(tool.Get("name")), false)
			entries = append(entries, entry{index, server, tool, name})
			counts[name]++
		}
	}
	result := []any{}
	for _, entry := range entries {
		raw := stringValue(entry.tool.Get("name"))
		name := entry.name
		if counts[name] > 1 {
			name = canonicalMCPToolName(entry.server, raw, true)
		}
		if namesOnly {
			result = append(result, j.New("handleIndex", entry.index, "rawToolName", raw, "name", name))
			continue
		}
		vars := map[string]any{"server_name": entry.server, "tool_name": raw}
		override, found, err := h.maybeLlmString("mcp_tools."+entry.server+"."+raw+".description", vars)
		if err != nil {
			return nil, err
		}
		description := j.Trim(stringValue(entry.tool.Get("description")))
		external := strings.Join(strings.FieldsFunc(description, func(r rune) bool { return j.Trim(string(r)) == "" }), " ")
		external = j.SliceUTF16(external, 0, 500)
		catalogDescription, source := external, "mcp"
		if external == "" {
			source = "fallback"
		}
		if !found && (description == "" || external == "") {
			fallback, err := h.llmString("mcp_tools.default.description", vars)
			if err != nil {
				return nil, err
			}
			if description == "" {
				description = fallback
			}
			if external == "" {
				catalogDescription = fallback
			}
		}
		if found {
			description, catalogDescription = override, override
			if override != "" {
				source = "clara"
			}
		}
		schema := objectValue(j.Clone(entry.tool.Get("inputSchema")))
		if schema == nil {
			schema = j.New("type", "object", "properties", j.New())
		}
		if err := h.localizeMCPSchema(schema, entry.server, raw, nil); err != nil {
			return nil, err
		}
		catalog := j.New("name", name, "description", catalogDescription, "descriptionSource", source, "category", "MCP", "source", "mcp", "serverName", entry.server)
		definition := j.New("type", "function", "function", j.New("name", name, "description", description, "parameters", schema))
		result = append(result, j.New("handleIndex", entry.index, "rawToolName", raw, "name", name, "definition", definition, "catalog", catalog))
	}
	return result, nil
}

func (h *Handler) localizeMCPSchema(schema *j.Object, server, tool string, path []string) error {
	if schema == nil {
		return nil
	}
	if _, ok := schema.Get("description").(string); ok {
		target := "input_schema"
		if len(path) > 0 {
			target = "parameters." + strings.Join(path, ".")
		}
		description, _, err := h.maybeLlmString("mcp_tools."+server+"."+tool+"."+target+".description", map[string]any{"server_name": server, "tool_name": tool, "parameter": strings.Join(path, ".")})
		if err != nil {
			return err
		}
		if description != "" {
			schema.Set("description", description)
		}
	}
	descend := func(value any, key string) error {
		next := append(append([]string{}, path...), key)
		return h.localizeMCPSchema(objectValue(value), server, tool, next)
	}
	properties := objectValue(schema.Get("properties"))
	for _, name := range properties.Keys() {
		if err := descend(properties.Get(name), name); err != nil {
			return err
		}
	}
	if items, ok := schema.Get("items").([]any); ok {
		for index, item := range items {
			if err := descend(item, strconv.Itoa(index)); err != nil {
				return err
			}
		}
	} else if err := descend(schema.Get("items"), "items"); err != nil {
		return err
	}
	for _, keyword := range []string{"anyOf", "oneOf", "allOf"} {
		for index, variant := range values(schema.Get(keyword)) {
			next := append(append([]string{}, path...), keyword, strconv.Itoa(index))
			if err := h.localizeMCPSchema(objectValue(variant), server, tool, next); err != nil {
				return err
			}
		}
	}
	return nil
}
