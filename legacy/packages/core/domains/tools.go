package domains

import (
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) toolString(args *j.Object, field string, required bool) (string, error) {
	value := args.Get(field)
	if value == nil && !required {
		return "", nil
	}
	text, ok := value.(string)
	key := ""
	if !ok {
		key = "tool_errors.string_required"
	} else if required && j.Trim(text) == "" {
		key = "tool_errors.field_required"
	}
	if key != "" {
		message, err := h.llmString(key, map[string]any{"field": field})
		if err != nil {
			return "", err
		}
		return "", fmt.Errorf("%s", message)
	}
	return text, nil
}

func (h *Handler) toolStringOr(args *j.Object, field, fallback string) (string, error) {
	value, err := h.toolString(args, field, false)
	if value = j.Trim(value); value == "" {
		value = fallback
	}
	return value, err
}

func (h *Handler) toolNumber(args *j.Object, field string) (any, error) {
	value := args.Get(field)
	if value == nil || value == "" {
		return nil, nil
	}
	value = normalizeToolNumber(value)
	if number, ok := value.(float64); ok && !math.IsNaN(number) && !math.IsInf(number, 0) {
		return number, nil
	}
	message, err := h.llmString("tool_errors.finite_number_required", map[string]any{"field": field})
	if err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("%s", message)
}

func (h *Handler) tool(user string, input *j.Object) *j.Object {
	args, _ := input.Get("args").(*j.Object)
	if args == nil {
		args = j.New()
	}
	name := stringValue(input.Get("op"))
	switch name {
	case "automation_add", "automation_change", "automation_archive", "automation_query", "automation_history":
		return h.automationToolStep(h.done, user, input)
	case "media_list", "media_get", "get_available_assets_tags", "view_video":
		return h.mediaTool(h.done, user, input)
	}
	if name == "write_file" {
		return h.writeFileTool(user, input)
	}
	if name == "read_identity" {
		return h.readIdentityTool(user, input)
	}
	if name == "propose_identity_edit" {
		return h.prepareIdentityTool(user, input)
	}
	if name == "finish_identity_edit" {
		return h.finishIdentityTool(user, input)
	}
	if name == "load_skill" {
		wanted, err := h.toolString(args, "name", true)
		if err != nil {
			return j.New("error", err.Error())
		}
		for _, value := range arrayValue(objectValue(input.Get("context")).Get("skills")) {
			skill := objectValue(value)
			if skill.Get("name") == wanted {
				text, err := h.llmString("tool_results.contextual.skill_header", map[string]any{"skill_name": skill.Get("name"), "content": skill.Get("content")})
				return fileReply(text, err)
			}
		}
		text, err := h.llmString("tool_results.contextual.skill_not_found", map[string]any{"skill_name": wanted})
		if err != nil {
			return j.New("error", err.Error())
		}
		return j.New("result", j.New("ok", false, "text", text))
	}
	if name == "list_docs" || name == "read_doc" || name == "read_file" || name == "file-page" || name == "list_directory" {
		return h.fileTool(user, input)
	}
	q, _ := input.Get("pending").(*j.Object)
	path := ""
	if strings.HasPrefix(name, "scratchpad_") {
		var err error
		path, err = h.toolString(args, "path", name != "scratchpad_list")
		if err != nil {
			return j.New("error", err.Error())
		}
	}
	if q == nil {
		q = j.New("user", user, "callId", input.Get("callId"))
		if strings.HasPrefix(name, "scratchpad_") {
			q.Set("domain", "scratchpad")
			q.Set("path", path)
		}
		switch name {
		case "scratchpad_read":
			maximum, err := h.toolNumber(args, "max_bytes")
			if err != nil {
				return j.New("error", err.Error())
			}
			q.Set("op", "read")
			q.Set("maxBytes", maximum)
		case "scratchpad_write":
			mode, err := h.toolString(args, "mode", false)
			if err != nil {
				return j.New("error", err.Error())
			}
			if mode == "" && args.Get("mode") == nil {
				mode = "overwrite"
			}
			if mode != "overwrite" && mode != "append" {
				message, err := h.llmString("tool_errors.scratchpad.mode", nil)
				if err != nil {
					return j.New("error", err.Error())
				}
				return j.New("error", message)
			}
			content, ok := args.Get("content").(string)
			if !ok {
				message, err := h.llmString("tool_errors.string_required", map[string]any{"field": "content"})
				if err != nil {
					return j.New("error", err.Error())
				}
				return j.New("error", message)
			}
			q.Set("op", "write")
			q.Set("content", content)
			q.Set("mode", mode)
		case "scratchpad_json_write":
			// JavaScript supplies only its toJSON/undefined representation.
			// Ask after path validation and before preparing any write.
			content, ok := input.Get("json").(string)
			if !ok {
				return j.New("json", true)
			}
			q.Set("op", "write-json")
			q.Set("content", content)
		case "scratchpad_json_read":
			q.Set("op", "read-json")
		case "scratchpad_list":
			recursive, err := h.toolBoolean(args.Get("recursive"), "recursive")
			if err != nil {
				return j.New("error", err.Error())
			}
			limit, err := h.toolNumber(args, "limit")
			if err != nil {
				return j.New("error", err.Error())
			}
			q.Set("op", "list")
			q.Set("recursive", recursive == true)
			q.Set("limit", limit)
		case "presence_write":
			text, err := h.toolString(args, "text", true)
			if err != nil {
				return j.New("error", err.Error())
			}
			invocation := input.Get("invocationId")
			if invocation == nil {
				invocation = input.Get("callId")
			}
			at := input.Get("now")
			if at == nil {
				at = float64(time.Now().UnixMilli())
			}
			q.Set("domain", "presence")
			q.Set("op", "write")
			q.Set("text", text)
			q.Set("invocationId", invocation)
			q.Set("at", at)
		case "presence_read":
			id, err := h.toolString(args, "id", false)
			if err != nil {
				return j.New("error", err.Error())
			}
			q.Set("domain", "presence")
			if id != "" {
				q.Set("op", "read")
				q.Set("id", id)
				break
			}
			limit, err := h.toolNumber(args, "limit")
			if err != nil {
				return j.New("error", err.Error())
			}
			if limit == nil {
				limit = float64(10)
			}
			if number := limit.(float64); number < 1 || number != math.Trunc(number) || number > 9007199254740991 {
				return j.New("error", "limit must be a positive integer")
			}
			before, err := h.toolString(args, "before", false)
			if err != nil {
				return j.New("error", err.Error())
			}
			q.Set("op", "list")
			q.Set("limit", limit)
			q.Set("before", before)
		default:
			return j.New("error", "Unknown domain tool")
		}
	}
	q = q.Copy()
	if input.Get("recovering") == true {
		q.Set("recovering", true)
	}
	reply := h.privateCall(q)
	if next, ok := reply.Get("next").(*j.Object); ok {
		outer := input.Copy()
		outer.Del("recovering")
		outer.Set("pending", next)
		reply.Set("next", outer)
		return reply
	}
	if reply.Get("dates") != nil {
		reply.Set("codec", q)
		return reply
	}
	if reply.Get("error") != nil || reply.Get("syntax") != nil {
		return reply
	}
	value := reply.Get("result")
	var data any
	var text string
	var err error
	switch name {
	case "scratchpad_read":
		result := value.(*j.Object)
		text = stringValue(result.Get("content"))
		if result.Get("truncated") == true {
			var suffix string
			suffix, err = h.llmString("tool_results.scratchpad.truncated_suffix", map[string]any{"bytes": result.Get("bytes").(float64) - float64(len(j.UTF8(text)))})
			text += suffix
		}
		data = j.New("path", result.Get("path"), "bytes", result.Get("bytes"), "truncated", result.Get("truncated"))
	case "scratchpad_write":
		text, err = h.llmString("tool_results.scratchpad.wrote_file", map[string]any{"bytes": value.(*j.Object).Get("bytes"), "path": path})
		data = value
	case "scratchpad_json_write":
		text, err = h.llmString("tool_results.scratchpad.wrote_json", map[string]any{"path": path})
		data = value
	case "scratchpad_json_read":
		if value == nil {
			text, err = h.llmString("tool_results.scratchpad.null", nil)
		} else {
			text = string(j.Pretty(value))
		}
		data = j.New("path", path, "value", value)
	case "scratchpad_list":
		lines := []string{}
		for _, value := range value.([]any) {
			entry := value.(*j.Object)
			line := stringValue(entry.Get("type")) + " " + stringValue(entry.Get("path"))
			if entry.Has("bytes") {
				line += " " + j.String(entry.Get("bytes")) + " bytes"
			}
			lines = append(lines, line)
		}
		text = strings.Join(lines, "\n")
		if len(lines) == 0 {
			text, err = h.llmString("tool_results.scratchpad.empty", nil)
		}
		data = j.New("root", filepath.Join(h.root, "scratchpad", user), "entries", value)
	case "presence_write":
		text = "Presence saved. Identical text reuses its existing entry and timestamp. The room shows the latest distinct states on the next model generation."
		data = j.New("entry", value)
	case "presence_read":
		if q.Get("op") == "read" {
			text = "Saved presence entry."
			data = j.New("entry", value)
		} else {
			text = "Your saved presence, newest first. Use next_before as before for the next page; null means the end."
			data = value
		}
	}
	if err != nil {
		return j.New("error", err.Error())
	}
	reply.Set("result", j.New("ok", true, "text", text, "data", data))
	return reply
}
