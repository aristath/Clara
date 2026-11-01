package shortcodes

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
)

// ValidateTarget checks the current capability snapshot. Core supplies authorized
// definitions, playbook availability and the shared execution-policy argument split.
func ValidateTarget(recipe *Object, definitions []any, playbookExists bool, args *Object) error {
	name := recipe.Get("tool_call")
	if truth(recipe.Get("playbook")) {
		name = "run_playbook"
	}
	var definition *Object
	for _, v := range definitions {
		d := object(v)
		if d.Get("type") == "function" && object(d.Get("function")).Get("name") == name {
			definition = object(d.Get("function"))
			break
		}
	}
	if definition == nil {
		return fmt.Errorf("Target %s is unknown or unavailable in this context", j.String(name))
	}
	if truth(recipe.Get("playbook")) && !playbookExists {
		return fmt.Errorf("Playbook %s does not exist", j.String(recipe.Get("playbook")))
	}
	mapping := recipe.Get("tool_call_args")
	if truth(recipe.Get("playbook")) {
		mapping = j.New()
	}
	return validateArgs(args, definition.Get("parameters"), mapping, "arguments")
}
func validateArgs(value, rawSchema, mapping any, path string) error {
	schema := object(rawSchema)
	if schema == nil {
		return nil
	}
	if truth(schema.Get("anyOf")) || truth(schema.Get("oneOf")) || truth(schema.Get("$ref")) {
		return nil
	}
	types := array(schema.Get("type"))
	if kind, ok := schema.Get("type").(string); ok {
		types = []any{kind}
	}
	if len(types) > 0 {
		match := false
		for _, kind := range types {
			switch kind {
			case "null":
				match = match || value == nil
			case "object":
				match = match || object(value) != nil
			case "array":
				_, ok := value.([]any)
				match = match || ok
			case "integer":
				n, ok := value.(float64)
				match = match || ok && !math.IsInf(n, 0) && !math.IsNaN(n) && math.Trunc(n) == n
			case "number":
				_, ok := value.(float64)
				match = match || ok
			case "boolean":
				_, ok := value.(bool)
				match = match || ok
			case "string":
				_, ok := value.(string)
				match = match || ok
			}
		}
		if !match {
			return fmt.Errorf("%s has an incompatible type for its target", path)
		}
	}
	if choices, ok := schema.Get("enum").([]any); ok && mapping != "$content" {
		match := false
		for _, choice := range choices {
			match = match || j.DeepEqual(choice, value)
		}
		if !match {
			return fmt.Errorf("%s is not an allowed target value", path)
		}
	}
	if o := object(value); o != nil {
		properties := object(schema.Get("properties"))
		for _, key := range array(schema.Get("required")) {
			k := j.String(key)
			if !o.Has(k) {
				return fmt.Errorf("%s.%s is required by the target", path, k)
			}
		}
		for _, k := range o.Keys() {
			if schema.Get("additionalProperties") == false && !properties.Has(k) {
				return fmt.Errorf("%s.%s is not accepted by the target", path, k)
			}
			next := properties.Get(k)
			if next == nil {
				next = schema.Get("additionalProperties")
			}
			if err := validateArgs(o.Get(k), next, object(mapping).Get(k), path+"."+k); err != nil {
				return err
			}
		}
	}
	if a, ok := value.([]any); ok {
		for i, item := range a {
			var mapped any
			if m := array(mapping); i < len(m) {
				mapped = m[i]
			}
			if err := validateArgs(item, schema.Get("items"), mapped, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	}
	return nil
}
