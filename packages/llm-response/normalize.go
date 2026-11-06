package response

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"sort"
	"strings"
)

func Delta(delta *Object, combined bool) *Object {
	reasoning := ""
	fields := []string{"reasoning_content", "thinking", "reasoning"}
	if combined {
		fields = []string{"reasoning", "reasoning_content", "thinking"}
	}
	for _, key := range fields {
		s := text(delta.Get(key))
		if combined {
			reasoning += s
		} else if s != "" {
			reasoning = s
			break
		}
	}
	return New("content", text(delta.Get("content")), "reasoning", reasoning)
}

type callState struct {
	id              any
	name, arguments strings.Builder
	raw             *Object
	merged          bool
}
type Calls struct {
	last  float64
	calls map[float64]*callState
}

func (c *Calls) Add(delta *Object, chat bool) {
	if delta == nil {
		return
	}
	if c.calls == nil {
		c.calls = map[float64]*callState{}
	}
	index := c.last
	if delta.Get("index") != nil {
		index = num(delta.Get("index"))
	}
	if !finite(index) {
		index = c.last
	}
	c.last = index
	old := c.calls[index]
	f := obj(delta.Get("function"))
	if old == nil {
		old = &callState{id: ""}
		c.calls[index] = old
		if chat {
			old.raw = j.Clone(delta).(*Object)
			old.raw.Set("index", index)
			old.arguments.WriteString(text(f.Get("arguments")))
			return
		}
	}
	if chat {
		merged := old.raw.Ensure("function")
		if !merged.Has("arguments") {
			merged.Set("arguments", "")
		}
		old.merged = true
		old.arguments.WriteString(text(f.Get("arguments")))
		if merged.Get("name") == nil && f.Has("name") {
			merged.Set("name", f.Get("name"))
		}
		return
	}
	if truth(delta.Get("id")) {
		old.id = delta.Get("id")
	}
	if truth(f.Get("name")) {
		old.name.WriteString(j.String(f.Get("name")))
	}
	if truth(f.Get("arguments")) {
		old.arguments.WriteString(j.String(f.Get("arguments")))
	}
}
func (c *Calls) Result(chat bool) []any {
	keys := []float64{}
	for key := range c.calls {
		keys = append(keys, key)
	}
	sort.Float64s(keys)
	out := []any{}
	for _, key := range keys {
		call := c.calls[key]
		if chat {
			if call.merged {
				call.raw.Ensure("function").Set("arguments", call.arguments.String())
			}
			out = append(out, call.raw)
			continue
		}
		name := call.name.String()
		if name == "" {
			continue
		}
		arguments := call.arguments.String()
		if arguments == "" {
			arguments = "{}"
		}
		out = append(out, New("id", call.id, "name", name, "arguments", arguments))
	}
	return out
}
func FirstCall(calls []any) []any {
	valid := []any{}
	for _, v := range calls {
		if truth(obj(obj(v).Get("function")).Get("name")) {
			valid = append(valid, v)
		}
	}
	sort.SliceStable(valid, func(i, j int) bool { return num(obj(valid[i]).Get("index")) < num(obj(valid[j]).Get("index")) })
	if len(valid) > 1 {
		valid = valid[:1]
	}
	return valid
}

var outerXML = rx(`(?is)<tool_call>\s*<function=([\w.-]+)\s*>(.*?)(?:</function>\s*)?(?:</tool_call>|$)`)
var stripXML = rx(`(?is)<tool_call>.*?(?:</tool_call>|$)`)
var parameter = rx(`(?i)<parameter=([\w.-]+)\s*>`)
var parameterEnd = rx(`(?i)</parameter>|<parameter=|</function>|</tool_call>`)
var hasParameter = rx(`(?i)<parameter=`)
var hiddenThinking = rx(`(?is)<think>.*?(?:</think>|$)`)

func XML(s string) []any {
	out := []any{}
	for _, match := range outerXML.FindAllStringSubmatch(s, -1) {
		args := j.Trim(match[2])
		if hasParameter.MatchString(args) {
			values := New()
			for _, loc := range parameter.FindAllStringSubmatchIndex(args, -1) {
				body := args[loc[1]:]
				if end := parameterEnd.FindStringIndex(body); end != nil {
					body = body[:end[0]]
				}
				body = j.Trim(body)
				v, err := j.Decode([]byte(body))
				if err != nil {
					v = body
				}
				values.Set(args[loc[2]:loc[3]], v)
			}
			args = js(values)
		}
		v, err := j.Decode([]byte(args))
		if err != nil || obj(v) == nil {
			continue
		}
		out = append(out, New("name", match[1], "arguments", args))
	}
	return out
}
func StripXML(s string) string { return j.Trim(stripXML.ReplaceAllString(s, "")) }
func Visible(s string) string  { return j.Trim(hiddenThinking.ReplaceAllString(StripXML(s), " ")) }
func validArguments(v any) bool {
	parsed, err := j.Decode([]byte(j.String(v)))
	return err == nil && obj(parsed) != nil
}

// Plans retain original objects in the host where no model-facing change is needed.
func History(messages []any) []any {
	out := []any{}
	textual := map[string]any{}
	for index, v := range messages {
		m := obj(v)
		calls := arr(m.Get("tool_calls"))
		invalid := false
		for _, c := range calls {
			call := obj(c)
			if call.Get("type") == "function" && !validArguments(obj(call.Get("function")).Get("arguments")) {
				invalid = true
			}
		}
		if m.Get("role") == "assistant" && invalid {
			if truth(m.Get("content")) {
				out = append(out, New("index", index, "withoutCalls", true))
			}
			for _, v := range calls {
				call := obj(v)
				f := obj(call.Get("function"))
				args := f.Get("arguments")
				name := f.Get("name")
				if call.Get("type") != "function" {
					f = obj(call.Get("custom"))
					name = f.Get("name")
					args = f.Get("input")
				}
				textual[js(call.Get("id"))] = name
				out = append(out, New("message", New("role", "system", "name", "clara_runtime", "content", runtime(New("kind", "tool_call", "name", name, "call_id", call.Get("id"), "arguments", args, "invalid_arguments", true)))))
			}
			continue
		}
		if name, ok := textual[js(m.Get("tool_call_id"))]; m.Get("role") == "tool" && ok {
			id := js(m.Get("tool_call_id"))
			delete(textual, id)
			result, ok := m.Get("content").(string)
			if !ok {
				for _, v := range arr(m.Get("content")) {
					result += text(obj(v).Get("text"))
				}
			}
			out = append(out, New("message", New("role", "system", "name", "clara_runtime", "content", runtime(New("kind", "tool_result", "name", name, "call_id", m.Get("tool_call_id"), "result", result)))))
		} else {
			out = append(out, New("index", index))
		}
	}
	return out
}

var rolePatterns = []*regexp.Regexp{
	rx(`(?i)system\s+(?:messages?|roles?|prompts?)[^\n]*(?:beginning|first|start|middle|position|not allowed|not supported|unsupported|only)`),
	rx(`(?i)(?:unexpected|unsupported|invalid)[^\n]*(?:role[^\n]*system|system[^\n]*role)`),
	rx(`(?i)roles?\s+must\s+alternate`),
	rx(`(?i)no user (?:query|message) found`),
}

func RejectsSystem(e *Object) bool {
	if e == nil {
		return false
	}
	if e.Has("status") {
		n := num(e.Get("status"))
		if n != 400 && n != 422 && n != 500 {
			return false
		}
	}
	parts := []string{}
	for _, v := range []any{e.Get("message"), obj(e.Get("error")).Get("message")} {
		if truth(v) {
			parts = append(parts, j.String(v))
		}
	}
	s := strings.Join(parts, " ")
	for _, pattern := range rolePatterns {
		if pattern.MatchString(s) {
			return true
		}
	}
	return false
}
func SystemFallback(messages []any) []any {
	out := []any{}
	found := false
	for i, v := range messages {
		m := obj(v)
		if i == 0 || m.Get("role") != "system" {
			out = append(out, New("index", i))
			continue
		}
		found = true
		const label = "Runtime message (system-role fallback; not spoken by the user):\n"
		var content any
		if s, ok := m.Get("content").(string); ok {
			content = label + s
		} else {
			content = append([]any{New("type", "text", "text", label)}, arr(m.Get("content"))...)
		}
		name := m.Get("name")
		if name == nil {
			name = "clara_runtime"
		}
		out = append(out, New("message", New("role", "user", "name", name, "content", content)))
	}
	if !found {
		return nil
	}
	return out
}
