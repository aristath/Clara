// Package identity owns Clara's identity rules. All filesystem I/O is delegated
// to storage; the existing revision files are the complete persistent state.
package identity

import (
	"fmt"
	"reflect"
	"regexp"
	"strings"
)

const Core = "SOUL-CORE.md"
const InnerCore = "SOUL-CORE-SUBCONSCIOUS.md"

var modes = []string{"chat", "subconscious", "autonomy"}
var moduleName = regexp.MustCompile(`^SOUL-[A-Z0-9]+(?:-[A-Z0-9]+)*\.md$`)
var innerName = regexp.MustCompile(`^SOUL-[A-Z0-9]+(?:-[A-Z0-9]+)*-SUBCONSCIOUS\.md$`)

type Error struct{ Code, Message string }

func (e *Error) Error() string     { return e.Message }
func invalid(message string) error { return &Error{"SOUL_VALIDATION", message} }
func conflict() error {
	return &Error{"IDENTITY_CONFLICT", "Identity changed since this edit started. Your draft is retained; reload the current identity before saving again."}
}

type Definition struct {
	Modules      map[string]string   `json:"modules"`
	Compositions map[string][]string `json:"compositions"`
}

func CoreDefinition(content string) *Definition {
	return &Definition{map[string]string{Core: content, InnerCore: content}, map[string][]string{"chat": {Core}, "subconscious": {InnerCore}, "autonomy": {InnerCore}}}
}
func Validate(value any) (*Definition, error) {
	switch input := value.(type) {
	case *Definition:
		if input != nil {
			return validateDefinition(input.Modules, input.Compositions)
		}
	case map[string]any:
		modules, _ := input["modules"].(map[string]any)
		compositions, _ := input["compositions"].(map[string]any)
		return validateDefinition(modules, compositions)
	}
	return nil, invalid("Provide modules and compositions")
}

// Native maps and decoded JSON use the same rules and produce an independent
// typed copy. No conversion back to untyped maps or JSON is needed.
func validateDefinition[M, C any](modules map[string]M, compositions map[string]C) (*Definition, error) {
	if modules == nil {
		return nil, invalid("SOUL modules must be an object")
	}
	d := &Definition{Modules: map[string]string{}, Compositions: map[string][]string{}}
	for name, content := range modules {
		if !moduleName.MatchString(name) {
			return nil, invalid(fmt.Sprintf("Invalid module name %s; use SOUL-NAME.md with uppercase letters, numbers and hyphens", name))
		}
		text, ok := any(content).(string)
		if !ok {
			return nil, invalid("Module " + name + " must contain Markdown text")
		}
		d.Modules[name] = text
	}
	if _, ok := d.Modules[Core]; !ok {
		return nil, invalid("SOUL-CORE.md is required")
	}
	if compositions == nil {
		return nil, invalid("SOUL compositions must be an object")
	}
	for mode := range compositions {
		if mode != "chat" && mode != "subconscious" && mode != "autonomy" {
			return nil, invalid("Unknown SOUL context; use chat, subconscious or autonomy")
		}
	}
	for _, mode := range modes {
		var names []string
		var err error
		switch list := any(compositions[mode]).(type) {
		case []string:
			if list == nil {
				return nil, invalid(mode + " must list existing module filenames in order")
			}
			names, err = validateComposition(mode, list, d.Modules)
		case []any:
			names, err = validateComposition(mode, list, d.Modules)
		default:
			return nil, invalid(mode + " must list existing module filenames in order")
		}
		if err != nil {
			return nil, err
		}
		d.Compositions[mode] = names
	}
	return d, nil
}
func validateComposition[T any](mode string, list []T, modules map[string]string) ([]string, error) {
	seen := map[string]bool{}
	names := []string{}
	for _, item := range list {
		name, ok := any(item).(string)
		if !ok {
			return nil, invalid(mode + " must list existing module filenames in order")
		}
		if _, ok := modules[name]; !ok {
			return nil, invalid(mode + " must list existing module filenames in order")
		}
		if seen[name] {
			return nil, invalid(mode + " includes a module more than once")
		}
		seen[name] = true
		names = append(names, name)
	}
	core := Core
	if mode != "chat" {
		core = InnerCore
	}
	if !seen[core] {
		return nil, invalid(mode + " must include " + core)
	}
	for _, name := range names {
		if innerName.MatchString(name) != (mode != "chat") {
			return nil, invalid(mode + " can only include its own voice's SOUL modules")
		}
	}
	return names, nil
}
func (d *Definition) Compose(mode string) string {
	parts := []string{}
	for _, name := range d.Compositions[mode] {
		parts = append(parts, d.Modules[name])
	}
	return strings.Join(parts, "\n\n")
}
func (d *Definition) coreOnly() bool {
	for name := range d.Modules {
		if name != Core && name != InnerCore {
			return false
		}
	}
	for _, mode := range modes {
		names := d.Compositions[mode]
		if len(names) != 1 || !(names[0] == Core || mode != "chat" && names[0] == InnerCore) {
			return false
		}
	}
	return true
}
func sameDefinition(a, b *Definition) bool { return reflect.DeepEqual(a, b) }
