package playbooks

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"strconv"
	"strings"
)

func templateRegex(s string) *regexp.Regexp { return regexp.MustCompile(s) }

var tokenPattern = templateRegex(`\{\{([^}]+)\}\}`)
var itemExpression = templateRegex(`^(?:outer\.)*item(?:\.[\w-]+)?(?:\.json)?$`)
var outputExpression = templateRegex(`^[A-Za-z0-9_.-]+\.(?:output|json)$`)
var fieldExpression = templateRegex(`^[A-Za-z0-9_.-]+\.[\w-]+(?:\.json)?$`)
var substitutionPatterns = []*regexp.Regexp{
	templateRegex(`\{\{((?:outer\.)*item(?:\.[\w-]+)?)\.json(\?)?\}\}`),
	templateRegex(`\{\{([A-Za-z0-9_.-]+)\.([\w-]+)\.json(\?)?\}\}`),
	templateRegex(`\{\{([A-Za-z0-9_.-]+)\.json(\?)?\}\}`),
	templateRegex(`\{\{([A-Za-z0-9_.-]+)\.output(\?)?\}\}`),
	templateRegex(`\{\{([A-Za-z0-9_.-]+)\.([\w-]+)(\?)?\}\}`),
	templateRegex(`\{\{((?:outer\.)*item(?:\.[\w-]+)?)(\?)?\}\}`),
}

func reservedItem(id string) bool {
	return id == "item" || id == "outer" || strings.HasPrefix(id, "outer.")
}

// Orchestrator contexts are ordered literal replacements, unlike step templates.
// The host serializes JavaScript context values before crossing the JSON boundary.
func promptContext(template string, entries []any) string {
	for _, entry := range entries {
		pair := array(entry)
		replacement := "," // Array.join(undefined) uses a comma.
		if pair[1] != undefined {
			replacement = text(pair[1])
		}
		template = strings.ReplaceAll(template, "{{"+text(pair[0])+"}}", replacement)
	}
	return template
}
func pairMap(pairs []any) map[string]any {
	out := map[string]any{}
	for _, v := range pairs {
		p := array(v)
		if len(p) > 1 {
			out[text(p[0])] = p[1]
		}
	}
	return out
}
func getPair(values map[string]any, key string) any {
	if v, ok := values[key]; ok {
		return v
	}
	return undefined
}
func jsonField(raw any, field string) any {
	if raw == undefined {
		return undefined
	}
	v, e := j.Decode([]byte(j.String(raw)))
	if e != nil {
		return undefined
	}
	if o := object(v); o != nil {
		if o.Has(field) {
			return o.Get(field)
		}
	}
	if a, ok := v.([]any); ok {
		if field == "length" {
			return float64(len(a))
		}
		if i, err := strconv.Atoi(field); err == nil && i >= 0 && i < len(a) && strconv.Itoa(i) == field {
			return a[i]
		}
	}
	return undefined
}
func itemValue(chain string, stack []any) any {
	level := 0
	for strings.HasPrefix(chain, "outer.") {
		level++
		chain = chain[6:]
	}
	if level >= len(stack) {
		return undefined
	}
	if chain == "item" {
		return stack[level]
	}
	return jsonField(stack[level], chain[5:])
}
func substitute(template string, outputs map[string]any, stack []any) string {
	for _, match := range tokenPattern.FindAllStringSubmatch(template, -1) {
		s := match[1]
		expression := strings.TrimSuffix(s, "?")
		if s != j.Trim(s) || !(itemExpression.MatchString(expression) || outputExpression.MatchString(expression) || fieldExpression.MatchString(expression)) {
			invalid("Unsupported or unresolved template token %s", match[0])
		}
	}
	for pass, pattern := range substitutionPatterns {
		template = pattern.ReplaceAllStringFunc(template, func(match string) string {
			parts := pattern.FindStringSubmatch(match)
			optional := parts[len(parts)-1] != ""
			var value any
			json := pass < 3
			switch pass {
			case 0, 5:
				value = itemValue(parts[1], stack)
			case 1, 4:
				if reservedItem(parts[1]) {
					return match
				}
				value = jsonField(getPair(outputs, parts[1]), parts[2])
			case 2, 3:
				if reservedItem(parts[1]) {
					return match
				}
				value = getPair(outputs, parts[1])
			}
			if value == undefined {
				if !optional {
					invalid("Template token %s did not resolve", match)
				}
				value = ""
			} else if optional && json && value == nil {
				value = ""
			}
			if !json {
				if s, ok := value.(string); ok {
					return s
				}
			}
			return jsonText(value)
		})
	}
	return template
}
