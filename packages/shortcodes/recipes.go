package shortcodes

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"regexp"
	"slices"
	"strings"
)

var recipeName = regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
var reserved = []string{"think", "analysis", "tool_call", "tool_response", "tool_search", "tools_list", "script", "style", "pre", "code"}

func RecipeName(name string) (string, error) {
	if units(name) > 64 {
		return "", fmt.Errorf("Inline element names must be at most 64 characters to support native correction tools.")
	}
	if !recipeName.MatchString(name) || contains(reserved, name) || strings.HasPrefix(name, "clara_") {
		return "", fmt.Errorf("Use a lowercase shortcode name starting with a letter; reasoning, code, discovery and protocol names are reserved.")
	}
	return name, nil
}
func PropertyAccepts(prop *Object, value any) bool {
	if value == nil && prop.Get("default") == nil && truth(prop.Get("omit_if_default")) {
		return true
	}
	matches := false
	switch text(prop.Get("type")) {
	case "array":
		_, matches = value.([]any)
	case "object":
		matches = object(value) != nil
	case "integer":
		matches = j.SafeInteger(value)
	case "number":
		n, ok := value.(float64)
		matches = ok && !math.IsInf(n, 0) && !math.IsNaN(n)
	case "string":
		_, matches = value.(string)
	case "boolean":
		_, matches = value.(bool)
	}
	if !matches {
		return false
	}
	if prop.Get("valid_options") != nil {
		for _, v := range array(prop.Get("valid_options")) {
			if j.DeepEqual(v, value) {
				return true
			}
		}
		return false
	}
	return true
}
func ValidateRecipe(name string, value any) (*Object, error) {
	if _, err := RecipeName(name); err != nil {
		return nil, err
	}
	v := object(value)
	if v == nil {
		return nil, fmt.Errorf("Recipe must be a JSON object")
	}
	allowed := []string{"name", "description", "usage", "enabled", "has_content", "content_required", "show_content", "hide_content_prop", "continue_on_result", "props", "tool_call", "playbook", "tool_call_args", "examples"}
	for _, k := range v.Keys() {
		if !contains(allowed, k) {
			return nil, fmt.Errorf("Unknown recipe field %s", k)
		}
	}
	if v.Has("name") && v.Get("name") != name {
		return nil, fmt.Errorf("Recipe name must match its filename")
	}
	if !hasString(v, "description") || j.Trim(text(v.Get("description"))) == "" {
		return nil, fmt.Errorf("description must explain what the shortcode does")
	}
	if v.Has("usage") && (!hasString(v, "usage") || j.Trim(text(v.Get("usage"))) == "") {
		return nil, fmt.Errorf("usage must be nonempty how-to text")
	}
	for _, k := range []string{"enabled", "has_content", "content_required", "show_content", "continue_on_result"} {
		if v.Has(k) && !hasBool(v, k) {
			return nil, fmt.Errorf("%s must be boolean", k)
		}
	}
	if !hasBool(v, "has_content") {
		return nil, fmt.Errorf("has_content must be true or false")
	}
	if v.Get("content_required") == true && !truth(v.Get("has_content")) {
		return nil, fmt.Errorf("content_required=true requires has_content=true")
	}
	if hasString(v, "tool_call") == hasString(v, "playbook") {
		return nil, fmt.Errorf("Specify exactly one tool_call or playbook")
	}
	target := v.Get("tool_call")
	if target == nil {
		target = v.Get("playbook")
	}
	if s, ok := target.(string); !ok || j.Trim(s) == "" {
		return nil, fmt.Errorf("Target must have a name")
	}
	if v.Get("props") != nil && object(v.Get("props")) == nil {
		return nil, fmt.Errorf("props must be an object")
	}
	props := j.New()
	for _, k := range object(v.Get("props")).Keys() {
		raw := object(v.Get("props")).Get(k)
		p := object(raw)
		if !recipeName.MatchString(k) || contains([]string{"__proto__", "constructor", "prototype"}, k) {
			return nil, fmt.Errorf("Invalid property name %s", k)
		}
		if p == nil || !contains([]string{"string", "number", "integer", "boolean", "object", "array"}, j.String(p.Get("type"))) {
			return nil, fmt.Errorf("Invalid property type for %s", k)
		}
		for _, field := range p.Keys() {
			if !contains([]string{"type", "default", "omit_if_default", "valid_options", "description"}, field) {
				return nil, fmt.Errorf("Unknown property field in %s", k)
			}
		}
		if p.Has("omit_if_default") && !hasBool(p, "omit_if_default") {
			return nil, fmt.Errorf("omit_if_default for %s must be boolean", k)
		}
		if p.Has("valid_options") {
			if a, ok := p.Get("valid_options").([]any); !ok || len(a) == 0 {
				return nil, fmt.Errorf("valid_options for %s must be a nonempty array", k)
			}
		}
		if p.Has("description") && !hasString(p, "description") {
			return nil, fmt.Errorf("description for %s must be text", k)
		}
		if !p.Has("default") || !PropertyAccepts(p, p.Get("default")) {
			return nil, fmt.Errorf("%s must have a valid default of its declared type and allowed values", k)
		}
		for _, item := range array(p.Get("valid_options")) {
			if !PropertyAccepts(p.Without("valid_options"), item) {
				return nil, fmt.Errorf("valid_options for %s must match its type", k)
			}
		}
		props.Set(k, j.Clone(p))
	}
	if v.Has("hide_content_prop") && (!hasString(v, "hide_content_prop") || object(props.Get(text(v.Get("hide_content_prop")))).Get("type") != "boolean") {
		return nil, fmt.Errorf("hide_content_prop must name a declared boolean property")
	}
	args := v.Get("tool_call_args")
	if args == nil {
		args = j.New()
	}
	if object(args) == nil {
		return nil, fmt.Errorf("tool_call_args must be an object")
	}
	var referenceErr error
	walk(args, func(item any) {
		s, ok := item.(string)
		if !ok || !strings.HasPrefix(s, "$") || strings.HasPrefix(s, "$$") || referenceErr != nil {
			return
		}
		if s == "$content" {
			if !truth(v.Get("has_content")) {
				referenceErr = fmt.Errorf("$content requires has_content=true")
			}
			return
		}
		if !strings.HasPrefix(s, "$props.") || !props.Has(strings.TrimPrefix(s, "$props.")) {
			referenceErr = fmt.Errorf("Unknown argument reference %s; use $content, $props.NAME or $$ for a literal dollar prefix", s)
		}
	})
	if referenceErr != nil {
		return nil, referenceErr
	}
	if v.Has("examples") {
		if _, ok := v.Get("examples").([]any); !ok {
			return nil, fmt.Errorf("examples must be an array of strings")
		}
		for _, e := range array(v.Get("examples")) {
			if _, ok := e.(string); !ok {
				return nil, fmt.Errorf("examples must be an array of strings")
			}
		}
	}
	out := j.New("name", name, "description", v.Get("description"))
	if hasString(v, "usage") {
		out.Set("usage", v.Get("usage"))
	}
	out.Set("enabled", v.Get("enabled") != false)
	out.Set("has_content", v.Get("has_content"))
	if hasBool(v, "content_required") {
		out.Set("content_required", v.Get("content_required"))
	}
	out.Set("show_content", v.Get("show_content") != false)
	if hasString(v, "hide_content_prop") {
		out.Set("hide_content_prop", v.Get("hide_content_prop"))
	}
	out.Set("continue_on_result", v.Get("continue_on_result") == true)
	out.Set("props", props)
	if hasString(v, "tool_call") {
		out.Set("tool_call", j.Trim(text(v.Get("tool_call"))))
	} else {
		out.Set("playbook", j.Trim(j.String(v.Get("playbook"))))
	}
	out.Set("tool_call_args", j.Clone(args))
	examples := v.Get("examples")
	if examples == nil {
		examples = []any{}
	}
	out.Set("examples", examples)
	return out, nil
}
func walk(v any, visit func(any)) {
	visit(v)
	if a, ok := v.([]any); ok {
		for _, item := range a {
			walk(item, visit)
		}
	} else if o := object(v); o != nil {
		for _, item := range o.Values() {
			walk(item, visit)
		}
	}
}
func ResolveArguments(recipe, props *Object, content string) *Object {
	var resolve func(any) (any, bool)
	resolve = func(v any) (any, bool) {
		if s, ok := v.(string); ok {
			if strings.HasPrefix(s, "$$") {
				return s[1:], true
			}
			if s == "$content" {
				return content, true
			}
			if strings.HasPrefix(s, "$props.") {
				key := s[7:]
				return j.Clone(props.Get(key)), props.Has(key)
			}
		}
		if a, ok := v.([]any); ok {
			out := []any{}
			for _, item := range a {
				x, _ := resolve(item)
				out = append(out, x)
			}
			return out, true
		}
		if o := object(v); o != nil {
			out := j.New()
			for _, k := range o.Keys() {
				item := o.Get(k)
				if s, ok := item.(string); ok && strings.HasPrefix(s, "$props.") {
					key := s[7:]
					p := object(object(recipe.Get("props")).Get(key))
					if truth(p.Get("omit_if_default")) && j.DeepEqual(props.Get(key), p.Get("default")) {
						continue
					}
				}
				x, present := resolve(item)
				if present {
					out.Set(k, x)
				}
			}
			return out, true
		}
		return v, true
	}
	out, _ := resolve(recipe.Get("tool_call_args"))
	return object(out)
}
func ResolveProperties(recipe, attributes *Object) *Object {
	definitions := object(recipe.Get("props"))
	props := j.New()
	notes := []any{}
	names := definitions.Keys()
	for _, k := range names {
		props.Set(k, j.Clone(object(definitions.Get(k)).Get("default")))
	}
	for _, rawKey := range attributes.Keys() {
		rawValue := text(attributes.Get(rawKey))
		candidates := []string{}
		wanted := lower(rawKey)
		if definitions.Has(wanted) {
			candidates = append(candidates, wanted)
		} else {
			for _, k := range names {
				if near(k, wanted) {
					candidates = append(candidates, k)
				}
			}
		}
		if len(candidates) != 1 {
			notes = append(notes, fmt.Sprintf("Ignored unknown/ambiguous property %s; defaults retained", rawKey))
			continue
		}
		k := candidates[0]
		p := object(definitions.Get(k))
		if k != rawKey {
			notes = append(notes, fmt.Sprintf("Interpreted %s as %s", rawKey, k))
		}
		if p.Get("default") == nil && truth(p.Get("omit_if_default")) && lower(j.Trim(rawValue)) == "null" {
			props.Set(k, nil)
			continue
		}
		kind := text(p.Get("type"))
		value := equivalent(rawValue, kind)
		if kind == "object" || kind == "array" {
			if parsed, err := j.Decode([]byte(rawValue)); err == nil {
				value = parsed
			}
		}
		if _, ok := value.(string); ok && p.Get("valid_options") != nil {
			matches := []any{}
			wanted := lower(j.Trim(text(value)))
			for _, v := range array(p.Get("valid_options")) {
				if s, ok := v.(string); ok && lower(s) == wanted {
					matches = append(matches, v)
				}
			}
			if len(matches) == 1 {
				value = matches[0]
			}
		}
		if PropertyAccepts(p, value) {
			props.Set(k, value)
		} else {
			notes = append(notes, fmt.Sprintf("Used default for invalid %s: %s", k, j.Encode(p.Get("default"))))
		}
	}
	return j.New("props", props, "notes", notes)
}
func near(a, b string) bool {
	x, y := j.CodeUnits(a), j.CodeUnits(b)
	if len(x)-len(y) > 1 || len(y)-len(x) > 1 {
		return false
	}
	suffix := func(u []uint16, n int) []uint16 {
		if n >= len(u) {
			return nil
		}
		return u[n:]
	}
	for i := 0; i < max(len(x), len(y)); i++ {
		if i >= len(x) || i >= len(y) || x[i] != y[i] {
			return slices.Equal(suffix(x, i+1), suffix(y, i+1)) || slices.Equal(suffix(x, i), suffix(y, i+1)) || slices.Equal(suffix(x, i+1), suffix(y, i)) || i+1 < len(x) && i+1 < len(y) && x[i] == y[i+1] && x[i+1] == y[i] && slices.Equal(suffix(x, i+2), suffix(y, i+2))
		}
	}
	return true
}

func TargetInvocation(recipe, props *Object, content string) *Object {
	args := ResolveArguments(recipe, props, content)
	if truth(recipe.Get("playbook")) {
		return j.New("name", "run_playbook", "args", j.New("playbook_id", recipe.Get("playbook"), "inputs", args))
	}
	return j.New("name", recipe.Get("tool_call"), "args", args)
}
