package domains

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"

	settings "github.com/aristath/go-settings"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func (h *Handler) toolEntries() ([]any, error) {
	data, err := storage.ReadFile(filepath.Join(h.appRoot, "data/tools/registry.json"))
	if err != nil {
		return nil, err
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	entries, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf("Invalid tool registry")
	}
	names := map[string]bool{}
	for _, value := range entries {
		entry := objectValue(value)
		name := stringValue(entry.Get("name"))
		if name == "" || names[name] {
			return nil, fmt.Errorf("Duplicate or missing builtin tool registered: %s", name)
		}
		names[name] = true
	}
	return entries, nil
}

func toolProperties(definition *j.Object) *j.Object {
	return objectValue(objectValue(objectValue(definition.Get("function")).Get("parameters")).Get("properties"))
}

func (h *Handler) toolDefinition(entry, ctx *j.Object, user string) (*j.Object, error) {
	name := stringValue(entry.Get("name"))
	if folder := stringValue(entry.Get("playbook")); folder != "" {
		return h.playbookToolDefinition(folder, name)
	}
	definition := objectValue(entry.Get("definition"))
	if definition.Get("type") != "function" || objectValue(definition.Get("function")).Get("name") != name {
		return nil, fmt.Errorf("Invalid builtin tool definition: %s", name)
	}
	if entry.Get("contextual") != true {
		return definition, nil
	}
	properties := toolProperties(definition)
	if name == "read_identity" || name == "propose_identity_edit" {
		keys, modes := []any{"soul", "user"}, []string{"chat"}
		if toolVoice(user, ctx) == "subconscious" {
			keys, modes = []any{"soul"}, []string{"subconscious", "autonomy"}
		}
		objectValue(properties.Get("key")).Set("enum", keys)
		if name == "propose_identity_edit" {
			compositions := j.New()
			for _, mode := range modes {
				compositions.Set(mode, j.New("type", "array", "items", j.New("type", "string")))
			}
			objectValue(properties.Get("compositions")).Set("properties", compositions)
		}
	}
	if properties.Has("reasoning_effort") {
		effort := objectValue(properties.Get("reasoning_effort"))
		if levels, ok := ctx.Get("reasoningLevels").([]any); ok && len(levels) > 0 {
			effort.Set("enum", levels)
		} else {
			effort.Del("enum")
		}
	}
	if name == "load_skill" {
		names := []any{}
		for _, value := range arrayValue(ctx.Get("skills")) {
			names = append(names, objectValue(value).Get("name"))
		}
		objectValue(properties.Get("name")).Set("enum", names)
	}
	return definition, nil
}

func (h *Handler) localizeToolDefinition(definition, ctx *j.Object) error {
	levels := ctx.Get("reasoningLevels")
	if levels == nil {
		levels, _ = settings.ReasoningOptions(j.New())
	}
	skills := []string{}
	for _, value := range arrayValue(ctx.Get("skills")) {
		skill := objectValue(value)
		skills = append(skills, "- "+stringValue(skill.Get("name"))+": "+stringValue(skill.Get("description")))
	}
	vars := map[string]any{"local_datetime_format": "YYYY-MM-DD HH:mm:ss", "available_reasoning_levels": string(j.Encode(levels)), "available_skills": strings.Join(skills, "\n")}
	function := objectValue(definition.Get("function"))
	name := stringValue(function.Get("name"))
	description, err := h.llmString("tools."+name+".description", vars)
	if err != nil {
		return err
	}
	function.Set("description", description)
	properties := toolProperties(definition)
	for _, key := range properties.Keys() {
		schema := objectValue(properties.Get(key))
		if !schema.Has("description") {
			continue
		}
		field := key
		// Preserve the effective TS descriptions: these predecessor properties
		// shared a schema object and used the last field's localized string.
		switch name {
		case "cooking_find_pairings":
			if key == "ingredients" || key == "include_groups" || key == "exclude_groups" || key == "exclude_ingredients" {
				field = "candidates"
			}
		case "cooking_pairing_score":
			if key == "ingredient_a" {
				field = "ingredient_b"
			}
		case "cooking_compare_targets":
			if key == "target_a" {
				field = "target_b"
			}
		}
		description, err := h.llmString("tools."+name+".parameters."+field+".description", vars)
		if err != nil {
			return err
		}
		schema.Set("description", description)
	}
	if name == "run_playbook" && len(arrayValue(levels)) > 0 {
		if effort := objectValue(properties.Get("reasoning_effort")); effort != nil {
			effort.Set("enum", levels)
		}
	}
	return nil
}

// A never-created user directory can use bundled definitions. Once observed,
// its absence or replacement must not silently substitute those defaults.
func (h *Handler) registrySource(input *j.Object) (*j.Object, error) {
	h.sourceMu.Lock()
	known := h.source != nil
	h.sourceMu.Unlock()
	if !known && input.Get("source") == nil {
		_, err := storage.Stat(h.root)
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
	}
	source, err := h.sourceRoot(objectValue(input.Get("source")))
	if source == nil {
		return nil, err
	}
	return wireObject(source), err
}

func (h *Handler) toolRegistry(input *j.Object) (reply *j.Object) {
	if err := h.definitions.ObserveDefinitionSources(objectValue(input.Get("definitionSources"))); err != nil {
		return fileReply(nil, err)
	}
	var source *j.Object
	defer func() {
		reply.Set("definitionSources", wireObject(h.definitions.DefinitionSources()))
		if source != nil {
			reply.Set("source", source)
		}
	}()
	op := stringValue(input.Get("op"))
	if op == "immediate" {
		return j.New("result", immediateTool(stringValue(input.Get("name"))))
	}
	if op == "discovery-definitions" {
		definitions, err := h.discoveryDefinitions(values(input.Get("groups")))
		return fileReply(definitions, err)
	}
	if op == "mcp-name" {
		return j.New("result", canonicalMCPToolName(stringValue(input.Get("serverName")), stringValue(input.Get("toolName")), input.Get("forceHash") == true))
	}
	if op == "mcp-bindings" {
		bindings, err := h.mcpBindings(values(input.Get("handles")), input.Get("namesOnly") == true)
		if err == nil && input.Get("namesOnly") != true {
			schemas := objectValue(input.Get("songyaSchemas"))
			for _, value := range bindings {
				binding := objectValue(value)
				if objectValue(binding.Get("catalog")).Get("serverName") == "songya" {
					if schema := schemas.Get(stringValue(binding.Get("rawToolName"))); schema != nil {
						objectValue(objectValue(binding.Get("definition")).Get("function")).Set("parameters", j.Clone(schema))
					}
				}
			}
		}
		return fileReply(bindings, err)
	}
	if op == "normalize" {
		return j.New("result", normalizeToolArguments(input.Get("args"), input.Get("schema")))
	}
	if op == "mcp-arguments" {
		user, err := h.userID(stringValue(input.Get("user")))
		if err != nil {
			return fileReply(nil, err)
		}
		return j.New("result", mcpArguments(stringValue(input.Get("serverName")), stringValue(input.Get("rawToolName")), user, input.Get("args"), input.Get("schema")))
	}
	if op == "result-text" {
		text, err := h.toolResultText(input.Get("result"))
		return fileReply(text, err)
	}
	if op == "shell-output" {
		text, err := h.shellOutput(stringValue(input.Get("stdout")), stringValue(input.Get("stderr")), input.Get("exitCode"))
		reply := fileReply(text, err)
		if err != nil {
			reply.Set("storage", true)
		}
		return reply
	}
	if op == "limit-result" {
		return h.limitToolResult(input)
	}
	entries, err := h.toolEntries()
	if err != nil {
		return j.New("error", err.Error())
	}
	if op == "registered" {
		for _, value := range entries {
			if objectValue(value).Get("name") == input.Get("name") {
				return j.New("result", true)
			}
		}
		return j.New("result", false)
	}
	if op == "json-input" {
		_, err := h.toolString(objectValue(input.Get("args")), "path", true)
		return fileReply(nil, err)
	}
	if op == "mcp-resolve" {
		bindings, err := h.mcpBindings(values(input.Get("handles")), false)
		if err != nil {
			return fileReply(nil, err)
		}
		matches := []*j.Object{}
		for _, value := range bindings {
			binding := objectValue(value)
			if binding.Get("name") == input.Get("name") || binding.Get("rawToolName") == input.Get("name") {
				matches = append(matches, binding)
			}
		}
		if len(matches) != 1 {
			reason := "not found"
			if len(matches) > 1 {
				reason = "is ambiguous"
			}
			return j.New("error", fmt.Sprintf("Tool \"%s\" %s", stringValue(input.Get("name")), reason))
		}
		binding := matches[0]
		handle := objectValue(values(input.Get("handles"))[int(binding.Get("handleIndex").(float64))])
		return j.New("result", j.New("name", binding.Get("name"), "selectedMcp", j.New("serverName", handle.Get("name"), "rawToolName", binding.Get("rawToolName"), "handle", handle, "definition", binding.Get("definition"))))
	}
	ctx := objectValue(input.Get("context"))
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return j.New("error", err.Error())
	}
	if op == "catalog" {
		categories := map[string]any{}
		for _, value := range entries {
			entry := objectValue(value)
			categories[stringValue(entry.Get("name"))] = entry.Get("category")
		}
		result := []any{}
		for _, value := range arrayValue(input.Get("definitions")) {
			definition := objectValue(value)
			if definition.Get("type") != "function" {
				continue
			}
			function := objectValue(definition.Get("function"))
			name := stringValue(function.Get("name"))
			category := categories[name]
			if category == nil {
				category = "Other"
			}
			result = append(result, j.New("name", name, "description", stringValue(function.Get("description")), "category", category, "source", "builtin"))
		}
		if len(result) > 1 {
			order, err := workspace.NewLocaleOrder()
			if err != nil {
				return fileReply(nil, err)
			}
			defer order.Close()
			sort.SliceStable(result, func(i, k int) bool {
				a, b := objectValue(result[i]), objectValue(result[k])
				if compared := order.CompareString(stringValue(a.Get("category")), stringValue(b.Get("category"))); compared != 0 {
					return compared < 0
				}
				return order.CompareString(stringValue(a.Get("name")), stringValue(b.Get("name"))) < 0
			})
			if err := order.Err(); err != nil {
				return fileReply(nil, err)
			}
		}
		return j.New("result", result)
	}
	definitions := []any{}
	registered := false
	var sourceError error
	checkedSource := false
	for _, value := range entries {
		entry := objectValue(value)
		name := stringValue(entry.Get("name"))
		if (op == "definition" || op == "prepare") && input.Get("name") != name {
			continue
		}
		registered = true
		if input.Get("contextualOnly") == true && entry.Get("contextual") != true {
			continue
		}
		if entry.Get("agentRunner") == true && ctx.Get("agentRunner") != true || entry.Get("skills") == true && len(arrayValue(ctx.Get("skills"))) == 0 {
			continue
		}
		var definition *j.Object
		var err error
		if entry.Has("playbook") {
			if !checkedSource {
				source, sourceError = h.registrySource(input)
				checkedSource = true
			}
			err = sourceError
		}
		if err == nil {
			definition, err = h.toolDefinition(entry, ctx, user)
			if err == nil && op != "prepare" {
				err = h.localizeLightingSchema(definition)
			}
		}
		if err != nil {
			if entry.Has("playbook") && op == "definitions" {
				log.Printf("Media tool definition %s unavailable: %v", name, err)
				continue
			}
			failure := fileReply(nil, err)
			if entry.Has("playbook") {
				failure.Set("storage", true)
				failure.Set("retryable", true)
			}
			return failure
		}
		if op == "prepare" {
			schema := objectValue(definition.Get("function")).Get("parameters")
			return j.New("result", normalizeToolArguments(input.Get("args"), schema), "registered", true)
		}
		properties := toolProperties(definition)
		// Normalize internal settings before hiding them from model arguments.
		for _, key := range properties.Keys() {
			if objectValue(properties.Get(key)).Get("agent") == false {
				properties.Del(key)
			}
		}
		if input.Get("localize") != false && op != "definition" && !entry.Has("playbook") {
			if err := h.localizeToolDefinition(definition, ctx); err != nil {
				return j.New("error", err.Error())
			}
		}
		if op == "definition" {
			return j.New("result", definition)
		}
		definitions = append(definitions, definition)
	}
	if op == "definition" {
		return j.New("result", nil)
	}
	if op == "prepare" {
		return j.New("result", input.Get("args"), "registered", registered)
	}
	if op != "definitions" {
		return j.New("error", "Unknown tool registry operation: "+op)
	}
	return j.New("result", definitions)
}

// The native execution owner uses the registry's contracts for every startup path.
func executionFacts() *j.Object {
	return j.New("workflows", []any{"spawn_clara_agent", "consult_magi", "foreach", "repeat"},
		"songyaWrites", []any{"mcp__songya__save_memory", "mcp__songya__save_entity", "mcp__songya__save_topic", "mcp__songya__save_story"})
}

// Observations and conversation-local controls must remain runnable while all
// ordinary execution slots are occupied. Other tools use canonical admission.
func immediateTool(name string) bool {
	switch name {
	case "tool_job_status", "tool_job_wait", "tool_job_cancel", "loop_results", "read_tool_result",
		"conversation_memory_read", "conversation_memory_write", "chat_read_file", "chat_write_file", "chat_list_files", "chat_search_files":
		return true
	}
	return false
}

func (h *Handler) localizeLightingSchema(definition *j.Object) error {
	name := stringValue(objectValue(definition.Get("function")).Get("name"))
	properties := toolProperties(definition)
	var descriptions *j.Object
	prefix := ""
	switch name {
	case "control_lighting":
		descriptions = objectValue(objectValue(properties.Get("animation")).Get("properties"))
		prefix = "lighting.control."
	case "led_animation_save", "led_animation_play":
		descriptions = objectValue(objectValue(objectValue(properties.Get("steps")).Get("items")).Get("properties"))
		prefix = "lighting.step."
	default:
		return nil
	}
	for _, key := range descriptions.Keys() {
		description, err := h.llmString(prefix+key, nil)
		if err != nil {
			return err
		}
		objectValue(descriptions.Get(key)).Set("description", description)
	}
	return nil
}

// Discovery is presented by the same registry and localization owner as the
// operational schemas; the caller supplies its already-authorized groups.
func (h *Handler) discoveryDefinitions(groups []any) ([]any, error) {
	lines, ids := []string{}, []any{}
	for _, value := range groups {
		group := objectValue(value)
		id := stringValue(group.Get("id"))
		ids = append(ids, id)
		lines = append(lines, "- "+string(j.Encode(id))+": "+stringValue(group.Get("description")))
	}
	listing := strings.Join(lines, "\n")
	if listing == "" {
		listing = "(No permitted groups.)"
	}
	description, err := h.llmString("tools.tools_list.description", map[string]any{"groups": listing})
	if err != nil {
		return nil, err
	}
	group := j.New("type", "string", "minLength", float64(1))
	if len(ids) > 0 {
		group.Set("enum", ids)
	}
	fieldDescription, err := h.llmString("tools.tools_list.parameters.group.description", nil)
	if err != nil {
		return nil, err
	}
	group.Set("description", fieldDescription)
	return []any{j.New("type", "function", "function", j.New("name", "tools_list", "description", description,
		"parameters", j.New("type", "object", "properties", j.New("group", group), "additionalProperties", false)))}, nil
}
