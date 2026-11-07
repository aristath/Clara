package domains

import (
	"math"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

var toolNumberPattern = regexp.MustCompile(`(?i)^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$`)

// Normalize only schema-described fields. Domain handlers retain validation;
// ambiguous unions and opaque metadata keep their original representation.
func normalizeToolArguments(value, schema any) any {
	return normalizeToolValue(value, schema, schema, 0)
}

func normalizeToolNumber(value any) any {
	if text, ok := value.(string); ok && toolNumberPattern.MatchString(j.Trim(text)) {
		return j.Number(j.Trim(text))
	}
	return value
}

func normalizeToolBoolean(value any) any {
	if text, ok := value.(string); ok {
		switch strings.ToLower(j.Trim(text)) {
		case "on":
			return true
		case "off":
			return false
		}
		if normalized, ok := j.Bool(j.Trim(text)).(bool); ok {
			return normalized
		}
		return value
	}
	return j.Bool(value)
}

func toolSchemaReference(reference string, root any) any {
	if !strings.HasPrefix(reference, "#/") {
		return nil
	}
	for _, part := range strings.Split(reference[2:], "/") {
		object, ok := root.(*j.Object)
		if !ok {
			return nil
		}
		root = object.Get(strings.ReplaceAll(strings.ReplaceAll(part, "~1", "/"), "~0", "~"))
	}
	return root
}

func toolSchemaType(schema *j.Object) any {
	if kind := schema.Get("type"); kind != nil {
		return kind
	}
	if _, ok := schema.Get("properties").(*j.Object); ok {
		return "object"
	}
	if schema.Get("items") != nil {
		return "array"
	}
	return nil
}

func toolVariants(schema *j.Object) ([]any, bool) {
	value := schema.Get("anyOf")
	if value == nil {
		value = schema.Get("oneOf")
	}
	if variants, ok := value.([]any); ok {
		return variants, true
	}
	if kinds, ok := schema.Get("type").([]any); ok {
		variants := make([]any, len(kinds))
		for i, kind := range kinds {
			variant := schema.Copy()
			variant.Set("type", kind)
			variants[i] = variant
		}
		return variants, true
	}
	return nil, false
}

func toolSchemaItem(schema *j.Object, index int) any {
	if items, ok := schema.Get("items").([]any); ok {
		if index < len(items) {
			return items[index]
		}
		return nil
	}
	return schema.Get("items")
}

func toolValueEqual(a, b any) bool { return string(j.Encode(a)) == string(j.Encode(b)) }

func normalizeToolValue(value, raw, root any, depth int) any {
	schema, ok := raw.(*j.Object)
	if !ok || depth > 32 {
		return value
	}
	if reference, ok := schema.Get("$ref").(string); ok {
		if target := toolSchemaReference(reference, root); target != nil {
			return normalizeToolValue(value, target, root, depth+1)
		}
	}
	if parts, ok := schema.Get("allOf").([]any); ok {
		normalized := value
		for _, part := range parts {
			normalized = normalizeToolValue(normalized, part, root, depth+1)
		}
		valid := true
		for _, part := range parts {
			valid = valid && matchesToolSchema(normalized, part, root, depth+1)
		}
		if valid {
			value = normalized
		}
	}
	if variants, ok := toolVariants(schema); ok {
		native := []any{}
		for _, variant := range variants {
			if matchesToolSchema(value, variant, root, depth+1) {
				native = append(native, variant)
			}
		}
		if len(native) > 0 {
			variants = native
		}
		var result any
		found := false
		for _, variant := range variants {
			candidate := normalizeToolValue(value, variant, root, depth+1)
			if !matchesToolSchema(candidate, variant, root, depth+1) {
				continue
			}
			if found && !toolValueEqual(result, candidate) {
				return value
			}
			result, found = candidate, true
		}
		if found {
			return result
		}
		return value
	}
	if values, ok := schema.Get("enum").([]any); ok {
		for _, entry := range values {
			if toolValueEqual(entry, value) {
				return value
			}
		}
		if text, ok := value.(string); ok {
			var match any
			count := 0
			for _, entry := range values {
				if label, ok := entry.(string); ok && cases.Lower(language.Und).String(label) == cases.Lower(language.Und).String(j.Trim(text)) {
					match, count = label, count+1
				}
			}
			if count == 1 {
				return match
			}
		}
	}
	switch toolSchemaType(schema) {
	case "number", "integer":
		return normalizeToolNumber(value)
	case "boolean":
		return normalizeToolBoolean(value)
	case "string":
		switch v := value.(type) {
		case bool:
			return j.String(v)
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) {
				return j.String(v)
			}
		}
	case "object", "array":
		parsed := value
		container := false
		if text, ok := value.(string); ok {
			text = j.Trim(text)
			container = strings.HasPrefix(text, "[") || strings.HasPrefix(text, "{")
			if container {
				if decoded, err := j.Decode([]byte(text)); err == nil {
					parsed = decoded
				}
			}
		}
		if toolSchemaType(schema) == "object" {
			if object, ok := parsed.(*j.Object); ok {
				result := j.New()
				properties := objectValue(schema.Get("properties"))
				for _, key := range object.Keys() {
					property := schema.Get("additionalProperties")
					if properties.Has(key) {
						property = properties.Get(key)
					}
					result.Set(key, normalizeToolValue(object.Get(key), property, root, depth+1))
				}
				return result
			}
		} else {
			if items, ok := parsed.([]any); ok {
				result := make([]any, len(items))
				for i, item := range items {
					result[i] = normalizeToolValue(item, toolSchemaItem(schema, i), root, depth+1)
				}
				return result
			}
			if value != nil && !container {
				item := normalizeToolValue(parsed, schema.Get("items"), root, depth+1)
				if matchesToolSchema(item, schema.Get("items"), root, depth+1) {
					return []any{item}
				}
			}
		}
	}
	return value
}

// Shape matching selects unambiguous union conversions; business rules and
// numeric ranges remain the owning handler's responsibility.
func matchesToolSchema(value, raw, root any, depth int) bool {
	schema, ok := raw.(*j.Object)
	if !ok || depth > 32 {
		return false
	}
	if reference, ok := schema.Get("$ref").(string); ok {
		return matchesToolSchema(value, toolSchemaReference(reference, root), root, depth+1)
	}
	if values, ok := schema.Get("enum").([]any); ok {
		found := false
		for _, entry := range values {
			found = found || toolValueEqual(entry, value)
		}
		if !found {
			return false
		}
	}
	if schema.Has("const") && !toolValueEqual(schema.Get("const"), value) {
		return false
	}
	// The TS predecessor tests anyOf/oneOf before allOf, then type unions.
	variants := schema.Get("anyOf")
	if variants == nil {
		variants = schema.Get("oneOf")
	}
	if entries, ok := variants.([]any); ok {
		for _, entry := range entries {
			if matchesToolSchema(value, entry, root, depth+1) {
				return true
			}
		}
		return false
	}
	if parts, ok := schema.Get("allOf").([]any); ok {
		for _, part := range parts {
			if !matchesToolSchema(value, part, root, depth+1) {
				return false
			}
		}
	}
	if variants, ok := toolVariants(schema); ok {
		for _, variant := range variants {
			if matchesToolSchema(value, variant, root, depth+1) {
				return true
			}
		}
		return false
	}
	switch toolSchemaType(schema) {
	case "null":
		return value == nil
	case "number":
		n, ok := value.(float64)
		return ok && !math.IsNaN(n) && !math.IsInf(n, 0)
	case "integer":
		return j.SafeInteger(value)
	case "boolean":
		_, ok := value.(bool)
		return ok
	case "string":
		_, ok := value.(string)
		return ok
	case "array":
		items, ok := value.([]any)
		if !ok {
			return false
		}
		for i, item := range items {
			if schema.Get("items") != nil && !matchesToolSchema(item, toolSchemaItem(schema, i), root, depth+1) {
				return false
			}
		}
		return true
	case "object":
		object, ok := value.(*j.Object)
		if !ok {
			return false
		}
		if required, ok := schema.Get("required").([]any); ok {
			for _, key := range required {
				name, ok := key.(string)
				if !ok || !object.Has(name) {
					return false
				}
			}
		}
		properties := objectValue(schema.Get("properties"))
		for _, key := range properties.Keys() {
			if object.Has(key) && !matchesToolSchema(object.Get(key), properties.Get(key), root, depth+1) {
				return false
			}
		}
	}
	return true
}
