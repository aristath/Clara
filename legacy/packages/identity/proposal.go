package identity

import (
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

func proposalObject(value any) *j.Object { object, _ := value.(*j.Object); return object }
func proposalMap(value any) map[string]any {
	object := proposalObject(value)
	if object == nil {
		return nil
	}
	result := map[string]any{}
	for _, key := range object.Keys() {
		result[key] = object.Get(key)
	}
	return result
}

// Keep the established definition validator and browser module ordering. Ordered
// JSON also retains UTF-16 text when a proposal has not yet been published.
// CanonicalDefinition validates an owned definition and retains the established
// module and composition ordering for application and proposal callers.
func CanonicalDefinition(value any) (*j.Object, error) {
	object := proposalObject(value)
	if object == nil {
		return nil, invalid("Provide modules and compositions")
	}
	modules, compositions := proposalMap(object.Get("modules")), proposalMap(object.Get("compositions"))
	if _, err := Validate(map[string]any{"modules": modules, "compositions": compositions}); err != nil {
		return nil, err
	}
	names := proposalObject(object.Get("modules")).Keys()
	order := collate.New(language.Und)
	sort.SliceStable(names, func(a, b int) bool { return order.CompareString(names[a], names[b]) < 0 })
	canonical, lists := j.New(), j.New()
	for _, name := range names {
		canonical.Set(name, modules[name])
	}
	for _, mode := range modes {
		lists.Set(mode, j.Clone(compositions[mode]))
	}
	return j.New("modules", canonical, "compositions", lists), nil
}

func proposalView(definition *j.Object, voice string) *j.Object {
	modules, compositions := j.New(), j.New()
	private := voice == "subconscious"
	logical := func(name string) string {
		if private {
			return strings.TrimSuffix(name, "-SUBCONSCIOUS.md") + ".md"
		}
		return name
	}
	for _, name := range proposalObject(definition.Get("modules")).Keys() {
		if innerName.MatchString(name) == private {
			modules.Set(logical(name), proposalObject(definition.Get("modules")).Get(name))
		}
	}
	for _, mode := range modes {
		if (mode != "chat") != private {
			continue
		}
		names := []any{}
		for _, value := range proposalObject(definition.Get("compositions")).Get(mode).([]any) {
			names = append(names, logical(value.(string)))
		}
		compositions.Set(mode, names)
	}
	return j.New("modules", modules, "compositions", compositions)
}

func proposalChanges(current, proposed *j.Object) string {
	before, after := proposalObject(current.Get("modules")), proposalObject(proposed.Get("modules"))
	added, removed, edited := []string{}, []string{}, []string{}
	for _, key := range after.Keys() {
		if !before.Has(key) {
			added = append(added, key)
		} else if before.Get(key) != after.Get(key) {
			edited = append(edited, key)
		}
	}
	for _, key := range before.Keys() {
		if !after.Has(key) {
			removed = append(removed, key)
		}
	}
	list := func(names []string) string {
		if len(names) == 0 {
			return "none"
		}
		return strings.Join(names, ", ")
	}
	lines := []string{"Added modules: " + list(added), "Removed modules: " + list(removed), "Edited modules: " + list(edited)}
	before, after = proposalObject(current.Get("compositions")), proposalObject(proposed.Get("compositions"))
	for _, mode := range modes {
		if !j.DeepEqual(before.Get(mode), after.Get(mode)) {
			lines = append(lines, mode+" composition: "+string(j.Encode(before.Get(mode)))+" -> "+string(j.Encode(after.Get(mode))))
		}
	}
	return strings.Join(lines, "\n")
}

func proposalCore(content string) *j.Object {
	return j.New("modules", j.New(Core, content, InnerCore, content), "compositions", j.New("chat", []any{Core}, "subconscious", []any{InnerCore}, "autonomy", []any{InnerCore}))
}

// ReadSoulView shares the proposal owner's canonical module ordering and voice
// projection. Legacy stored text remains readable through its core modules.
func ReadSoulView(original *j.Object, voice string) (*j.Object, error) {
	if voice != "front" && voice != "subconscious" {
		return nil, errors.New("Unknown SOUL voice")
	}
	value := original.Get("soulDefinition")
	if value == nil {
		content, _ := original.Get("content").(string)
		value = proposalCore(content)
	}
	definition, err := CanonicalDefinition(value)
	if err != nil {
		return nil, err
	}
	return proposalView(definition, voice), nil
}

func prepareSoulProposal(q *j.Object) (any, error) {
	voice, _ := q.Get("voice").(string)
	if voice == "" {
		voice = "front"
	}
	if voice != "front" && voice != "subconscious" {
		return nil, errors.New("Unknown SOUL proposal voice")
	}
	value := proposalObject(q.Get("original")).Get("soulDefinition")
	if value == nil {
		value = proposalCore("")
	}
	current, err := CanonicalDefinition(value)
	if err != nil {
		return nil, err
	}
	view := proposalView(current, voice)
	// Legacy review text includes the stored body even when no definition exists.
	display := view
	if proposalObject(q.Get("original")).Get("soulDefinition") == nil {
		content, _ := proposalObject(q.Get("original")).Get("content").(string)
		display = proposalView(proposalCore(content), voice)
	}
	physical := func(name string) (string, error) {
		if !moduleName.MatchString(name) || innerName.MatchString(name) {
			return "", fmt.Errorf("Use your logical SOUL-NAME.md filenames from read_identity; %s is not an editable logical name", name)
		}
		if voice == "subconscious" {
			name = strings.TrimSuffix(name, ".md") + "-SUBCONSCIOUS.md"
		}
		return name, nil
	}
	args := proposalObject(q.Get("args"))
	if q.Get("kind") == "draft" {
		for _, value := range []any{args.Get("modules"), args.Get("compositions")} {
			if value == nil || value == false || value == "" || value == float64(0) {
				return nil, errors.New("Provide complete modules and compositions")
			}
		}
		// The predecessor spreads complete draft modules into a patch. Nonempty
		// arrays/text expose numeric key 0, which is not a logical module name.
		list, _ := args.Get("modules").([]any)
		text, _ := args.Get("modules").(string)
		if len(list) > 0 || len(text) > 0 {
			_, err := physical("0")
			return nil, err
		}
		patch := proposalObject(args.Get("modules")).Copy()
		for _, name := range proposalObject(view.Get("modules")).Keys() {
			if !patch.Has(name) {
				patch.Set(name, nil)
			}
		}
		args = args.Copy()
		args.Set("modules", patch)
	}
	if args.Has("content") {
		if args.Has("modules") || args.Has("compositions") {
			return nil, errors.New("Use modules/compositions or content, not both. Read soul-modules.md.")
		}
		content, ok := args.Get("content").(string)
		if !ok {
			return nil, errors.New("content must be text")
		}
		if len(proposalObject(view.Get("modules")).Keys()) != 1 {
			return nil, errors.New("This SOUL has multiple modules. Propose changes with modules and/or compositions; read_identity can list or read modules if needed.")
		}
		args = j.New("modules", j.New(Core, content))
	}
	if !args.Has("modules") && !args.Has("compositions") {
		return nil, errors.New("Provide modules and/or compositions. Omitted modules and context lists stay unchanged.")
	}

	modules, compositions := proposalObject(current.Get("modules")).Copy(), proposalObject(current.Get("compositions")).Copy()
	if args.Has("modules") {
		patch := proposalObject(args.Get("modules"))
		if patch == nil {
			return nil, errors.New("modules must map SOUL-NAME.md filenames to complete text, or null to remove a module")
		}
		for _, name := range patch.Keys() {
			target, err := physical(name)
			if err != nil {
				return nil, err
			}
			content := patch.Get(name)
			if content == nil {
				if !modules.Has(target) {
					return nil, fmt.Errorf("Cannot remove missing module %s", name)
				}
				modules.Del(target)
			} else if _, ok := content.(string); ok {
				modules.Set(target, content)
			} else {
				return nil, fmt.Errorf("Module %s must contain complete text, or null to remove it", name)
			}
		}
	}
	if args.Has("compositions") {
		patch := proposalObject(args.Get("compositions"))
		if patch == nil {
			return nil, errors.New("compositions must map your available context names to ordered logical module filename lists")
		}
		allowed := []string{"chat"}
		if voice == "subconscious" {
			allowed = []string{"subconscious", "autonomy"}
		}
		for _, mode := range patch.Keys() {
			if !slices.Contains(allowed, mode) {
				return nil, fmt.Errorf("You can only edit your own compositions: %s", strings.Join(allowed, ", "))
			}
			values, ok := patch.Get(mode).([]any)
			if !ok {
				return nil, fmt.Errorf("%s must list existing module filenames in order", mode)
			}
			names := []any{}
			for _, value := range values {
				name, ok := value.(string)
				if !ok {
					return nil, fmt.Errorf("%s must list existing module filenames in order", mode)
				}
				name, err = physical(name)
				if err != nil {
					return nil, err
				}
				names = append(names, name)
			}
			compositions.Set(mode, names)
		}
	}
	if !modules.Has(InnerCore) {
		return nil, errors.New("SOUL-CORE.md cannot be removed")
	}
	for _, mode := range modes {
		for _, value := range compositions.Get(mode).([]any) {
			if innerName.MatchString(value.(string)) != (mode != "chat") {
				return nil, errors.New("A composition can only reference its own voice's modules")
			}
		}
	}
	definition, err := CanonicalDefinition(j.New("modules", modules, "compositions", compositions))
	if err != nil {
		return nil, err
	}
	proposed := proposalView(definition, voice)
	return j.New("soulDefinition", definition, "currentView", display, "proposedView", proposed, "changes", proposalChanges(display, proposed)), nil
}

// RunSoulProposal shares the native proposal implementation with Core.
func RunSoulProposal(q *j.Object) *j.Object {
	value, err := prepareSoulProposal(q)
	reply := j.New("result", value)
	if err != nil {
		reply.Set("error", err.Error())
		var domain *Error
		if errors.As(err, &domain) {
			reply.Set("code", domain.Code)
		}
	}
	return reply
}
