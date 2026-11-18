package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"strings"
)

func orderedSteps(steps []any) []any {
	pending := append([]any{}, steps...)
	out := []any{}
	local, emitted := map[string]bool{}, map[string]bool{}
	for _, v := range steps {
		local[text(object(v).Get("id"))] = true
	}
	for len(pending) > 0 {
		at := -1
		for i, v := range pending {
			ready := true
			for _, dependency := range array(object(v).Get("dependsOn")) {
				id := text(dependency)
				if local[id] && !emitted[id] {
					ready = false
					break
				}
			}
			if ready {
				at = i
				break
			}
		}
		if at < 0 {
			return steps
		}
		step := pending[at]
		pending = append(pending[:at], pending[at+1:]...)
		out = append(out, step)
		emitted[text(object(step).Get("id"))] = true
	}
	return out
}
func executionSteps(steps []any) []any {
	out := []any{}
	for _, v := range orderedSteps(steps) {
		step := object(v)
		kind, id := text(step.Get("type")), text(step.Get("id"))
		result := j.New("type", kind, "id", step.Get("id"), "label", coalesce(step.Get("label"), step.Get("id")))
		if number(step.Get("timeout")) > 0 {
			result.Set("timeout", step.Get("timeout"))
		}
		for _, key := range []string{"resumePolicy", "idempotencyKey"} {
			if truthy(step.Get(key)) {
				result.Set(key, step.Get(key))
			}
		}
		config := j.New()
		raw := object(step.Get("config"))
		switch kind {
		case "prompt", "magi", "shell", "tool":
			field := "prompt"
			if kind == "shell" {
				field = "command"
			}
			if kind == "tool" {
				field = "tool"
			}
			if !raw.Has(field) {
				label := kind
				if kind == "magi" {
					label = "prompt"
				}
				invalid(`Playbook step "%s" has invalid %s config`, id, label)
			}
			config.Set(field, raw.Get(field))
			if kind == "shell" && truthy(raw.Get("cwd")) {
				config.Set("cwd", raw.Get("cwd"))
			}
			if kind == "tool" && truthy(raw.Get("args")) {
				config.Set("args", raw.Get("args"))
			}
			if truthy(raw.Get("outputType")) {
				config.Set("outputType", raw.Get("outputType"))
			}
			if kind == "shell" && number(step.Get("timeout")) > 0 {
				config.Set("timeout", step.Get("timeout"))
			}
		case "orchestrator":
			config.Set("file", step.Get("file"))
		case "condition":
			config.Set("question", step.Get("question"))
		case "loop":
			if defined(step, "parseAs") {
				config.Set("parseAs", step.Get("parseAs"))
			}
			for _, key := range []string{"stepId", "itemsFrom", "concurrency"} {
				if truthy(step.Get(key)) {
					config.Set(key, step.Get(key))
				}
			}
		case "until":
			for _, key := range []string{"condition", "stopStepId", "stopPath", "stopEquals", "maxIterations"} {
				if defined(step, key) {
					config.Set(key, step.Get(key))
				}
			}
		default:
			invalid("Unsupported playbook step type: %s", j.String(step.Get("type")))
		}
		result.Set("config", config)
		switch kind {
		case "condition":
			result.Set("yes", executionSteps(array(step.Get("yes"))))
			result.Set("no", executionSteps(array(step.Get("no"))))
		case "loop", "until":
			result.Set("body", executionSteps(array(step.Get("body"))))
		}
		out = append(out, result)
	}
	return out
}
func executionTarget(p *Object) *Object {
	out := j.New("id", p.Get("id"), "name", p.Get("name"))
	for _, key := range []string{"cwd", "statePath", "playbookDir"} {
		if truthy(p.Get(key)) {
			out.Set(key, p.Get(key))
		}
	}
	out.Set("steps", executionSteps(array(p.Get("steps"))))
	return out
}
func stepSummary(step *Object) any {
	c := object(step.Get("config"))
	var raw any
	switch step.Get("type") {
	case "shell":
		raw = c.Get("command")
	case "orchestrator":
		raw = "orchestrator"
	case "tool":
		raw = c.Get("tool")
		if args := object(c.Get("args")); len(args.Keys()) > 0 {
			raw = j.String(raw) + "(" + strings.Join(args.Keys(), ", ") + ")"
		}
	case "prompt", "magi":
		raw = c.Get("prompt")
	case "condition":
		raw = c.Get("question")
	case "loop":
		raw = "loop"
		if truthy(c.Get("itemsFrom")) {
			raw = "loop " + j.String(c.Get("itemsFrom"))
		}
	case "until":
		raw = "until"
		if truthy(c.Get("condition")) {
			raw = "until " + j.String(c.Get("condition"))
		}
	}
	s := j.Trim(whitespace.ReplaceAllString(text(raw), " "))
	if s == "" {
		return nil
	}
	if sliceText(s, 80) != s {
		return sliceText(s, 79) + "…"
	}
	return s
}
func untilMet(step *Object, pairs []any) bool {
	c := object(step.Get("config"))
	id := text(c.Get("stopStepId"))
	if id == "" {
		return false
	}
	raw := getPair(pairMap(pairs), id)
	if raw == undefined {
		invalid(`Until step "%s" could not read stop step "%s"`, text(step.Get("id")), id)
	}
	value := parseJSON(normalizeOutput(text(raw)))
	if path := text(c.Get("stopPath")); path != "" {
		for _, segment := range strings.Split(path, ".") {
			if segment == "" {
				continue
			}
			o := object(value)
			if o == nil || !o.Has(segment) {
				value = undefined
				break
			}
			value = o.Get(segment)
		}
	}
	if !defined(c, "stopEquals") {
		return value == true
	}
	expected := c.Get("stopEquals")
	switch v := value.(type) {
	case nil:
		return expected == nil
	case string:
		return v == expected
	case bool:
		return v == expected
	case float64:
		n, ok := expected.(float64)
		return ok && (v == n && math.Signbit(v) == math.Signbit(n) || math.IsNaN(v) && math.IsNaN(n))
	}
	return false
}
func loopStart(id string, items []any, current any) int {
	if !truthy(current) || current == "running" {
		return 0
	}
	if current == "done" {
		return len(items)
	}
	for i, v := range items {
		if s, ok := v.(string); ok && s == current {
			return i
		}
	}
	invalid(`Loop "%s" state points to an item that is not in the current item list`, id)
	return 0
}
func loopBody(steps []any, item, path string, states *Object) int {
	active := -1
	for i, v := range steps {
		step := object(v)
		key := text(step.Get("id"))
		if path != "" {
			key = path + "/" + key
		}
		value := states.Get(key)
		if value == item || step.Get("type") == "loop" && truthy(value) && value != "done" {
			active = i
			break
		}
	}
	if active < 0 {
		return 0
	}
	indexes := map[string]int{}
	for i, v := range steps {
		indexes[text(object(v).Get("id"))] = i
	}
	visited := map[string]bool{}
	start := active
	var visit func(*Object)
	visit = func(step *Object) {
		for _, id := range requiredRefs(step) {
			if visited[id] {
				continue
			}
			visited[id] = true
			i, ok := indexes[id]
			if !ok || i >= active {
				continue
			}
			start = min(start, i)
			visit(object(steps[i]))
		}
	}
	visit(object(steps[active]))
	return start
}
func requiredRefs(step *Object) []string {
	c := object(step.Get("config"))
	out := []string{}
	if step.Get("type") == "loop" && truthy(c.Get("stepId")) {
		out = append(out, text(c.Get("stepId")))
	}
	templates := []string{}
	switch step.Get("type") {
	case "prompt", "magi":
		templates = append(templates, text(c.Get("prompt")))
	case "condition":
		templates = append(templates, text(c.Get("question")))
	case "shell":
		templates = append(templates, text(c.Get("command")), text(c.Get("cwd")))
	case "until":
		templates = append(templates, text(c.Get("condition")))
	}
	for _, template := range templates {
		for _, token := range tokenPattern.FindAllStringSubmatch(template, -1) {
			s := j.Trim(token[1])
			if strings.HasSuffix(s, "?") || s == "item" || strings.HasPrefix(s, "item.") || reservedItem(s) {
				continue
			}
			match := referencePattern.FindStringSubmatch(s)
			if match != nil {
				out = append(out, match[1])
			}
		}
	}
	return out
}

var referencePattern = templateRegex(`^([A-Za-z0-9_.-]+)\.(?:output|json|[\w-]+(?:\.json)?)$`)
var exactJSONTemplate = templateRegex(`^\{\{[^}]+\.json\??\}\}$`)

func toolArgValue(value any, outputs map[string]any, stack []any) any {
	switch v := value.(type) {
	case string:
		s := substitute(v, outputs, stack)
		if exactJSONTemplate.MatchString(v) {
			return parseJSON(s)
		}
		return s
	case []any:
		out := []any{}
		for _, item := range v {
			out = append(out, toolArgValue(item, outputs, stack))
		}
		return out
	case *Object:
		out := j.New()
		for _, key := range v.Keys() {
			out.Set(key, toolArgValue(v.Get(key), outputs, stack))
		}
		return out
	}
	return value
}
func toolInput(step *Object, pairs, stack []any) *Object {
	c := object(step.Get("config"))
	outputs := pairMap(pairs)
	name := j.Trim(substitute(text(c.Get("tool")), outputs, stack))
	if name == "" {
		invalid(`Playbook step "%s" must specify a tool`, text(step.Get("id")))
	}
	args := toolArgValue(coalesce(c.Get("args"), j.New()), outputs, stack)
	if object(args) == nil {
		invalid(`Playbook step "%s" tool args must be an object`, text(step.Get("id")))
	}
	return j.New("toolName", name, "args", args)
}
