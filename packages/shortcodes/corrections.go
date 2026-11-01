package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"strings"
)

var correctionName = regexp.MustCompile(`^<?([a-z][a-z0-9_-]{0,63})`)

func InlineActionToolName(s string) any {
	s = j.Trim(s)
	m := correctionName.FindStringSubmatchIndex(s)
	if m == nil || !boundary(s[m[1]:]) {
		return nil
	}
	return s[m[2]:m[3]]
}
func escape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}
func attribute(name string, property *Object, value any) string {
	structured := property.Get("type") == "object" || property.Get("type") == "array"
	raw := j.String(value)
	quote := "\""
	if structured {
		raw = string(j.Encode(value))
		quote = "'"
	}
	encoded := escape(raw)
	if structured {
		encoded = strings.ReplaceAll(encoded, "'", "&apos;")
	} else {
		encoded = strings.ReplaceAll(encoded, "\"", "&quot;")
	}
	return name + "=" + quote + encoded + quote
}

// CorrectionPlan provides syntax facts; application adapters own instruction text.
func CorrectionPlan(recipe *Object, supplied string) *Object {
	name := text(recipe.Get("name"))
	minimal := "<" + name + "/>"
	required := recipe.Get("content_required")
	if required == nil {
		required = recipe.Get("has_content")
	}
	if truth(required) {
		minimal = "<" + name + ">your content</" + name + ">"
	}
	attributes := j.New()
	definitions := object(recipe.Get("props"))
	for _, key := range definitions.Keys() {
		p := object(definitions.Get(key))
		syntax := attribute(key, p, p.Get("default"))
		if p.Get("type") != "object" && p.Get("type") != "array" {
			syntax = strings.ReplaceAll(syntax, "'", "&apos;")
		}
		attributes.Set(key, syntax)
	}
	result := j.New("minimal", minimal, "attributes", attributes)
	if supplied == name {
		return result
	}
	s := j.Trim(supplied)
	if !strings.HasPrefix(s, "<") {
		s = "<" + s
	}
	if !strings.HasSuffix(s, ">") {
		s += ">"
	}
	p := NewParser([]any{j.New("recipe", recipe, "revision", "correction")})
	first, err := p.Push(s)
	if err != nil {
		return result
	}
	last := p.Finish(true)
	outside := ""
	calls := []*Object{}
	for _, group := range []any{first.Get("events"), last.Get("events")} {
		for _, v := range array(group) {
			event := object(v)
			if event.Get("type") == "text" {
				outside += text(event.Get("text"))
			} else {
				calls = append(calls, object(event.Get("value")))
			}
		}
	}
	if len(calls) != 1 || !white(outside) || truth(calls[0].Get("error")) {
		return result
	}
	var attrs strings.Builder
	props := object(calls[0].Get("props"))
	for _, key := range props.Keys() {
		value := props.Get(key)
		property := object(definitions.Get(key))
		if !j.DeepEqual(value, property.Get("default")) {
			attrs.WriteByte(' ')
			attrs.WriteString(attribute(key, property, value))
		}
	}
	opening := "<" + name + attrs.String()
	body := text(calls[0].Get("content"))
	example := opening + "/>"
	if body != "" {
		example = opening + ">" + escape(body) + "</" + name + ">"
	}
	result.Set("example", example)
	return result
}
