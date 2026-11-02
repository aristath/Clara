package playbooks

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"regexp"
	"strings"
)

var definitionID = regexp.MustCompile(`^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$`)

func invalid(format string, args ...any) { panic(fmt.Errorf(format, args...)) }
func requiredString(v any, field string) string {
	s, ok := v.(string)
	if !ok {
		invalid("%s must be a string", field)
	}
	return s
}
func optionalString(v any, field string) any {
	if nullish(v) || v == "" {
		return nil
	}
	return requiredString(v, field)
}
func validID(v any, field string) string {
	s := j.Trim(requiredString(v, field))
	if !definitionID.MatchString(s) {
		invalid("%s must use lowercase letters, numbers, dots, underscores, or dashes", field)
	}
	return s
}
func knownKeys(v *Object, allowed, context string) {
	for _, key := range v.Keys() {
		if !includes(key, strings.Fields(allowed)...) {
			invalid("%s.%s is not supported", context, key)
		}
	}
}
func numeric(v any, field string, min, max float64) float64 {
	n, ok := j.Number(v).(float64)
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		invalid("%s must be a number", field)
	}
	return math.Max(min, math.Min(max, math.Trunc(n)))
}
func optionalInt(v any, field string, min, max float64) any {
	if nullish(v) || v == "" {
		return nil
	}
	return numeric(v, field, min, max)
}
func validBool(v any, field string) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	if s, ok := v.(string); ok {
		switch strings.ToLower(j.Trim(s)) {
		case "true":
			return true
		case "false":
			return false
		}
	}
	invalid("%s must be a boolean", field)
	return false
}
func choice(v any, field string, defaults any, choices ...string) any {
	if nullish(v) || v == "" {
		return defaults
	}
	s, ok := v.(string)
	if ok && includes(s, choices...) {
		return s
	}
	quoted := []string{}
	for _, s := range choices {
		quoted = append(quoted, fmt.Sprintf("%q", s))
	}
	message := quoted[0]
	if len(quoted) > 1 {
		message = strings.Join(quoted[:len(quoted)-1], ", ") + ", or " + quoted[len(quoted)-1]
		if len(quoted) == 2 {
			message = quoted[0] + " or " + quoted[1]
		}
	}
	invalid("%s must be %s", field, message)
	return nil
}
func stringArray(v any, field string) []any {
	if nullish(v) {
		return nil
	}
	a, ok := v.([]any)
	if !ok {
		invalid("%s must be an array of strings", field)
	}
	out := []any{}
	for _, item := range a {
		s, ok := item.(string)
		if !ok {
			invalid("%s must be an array of strings", field)
		}
		s = j.Trim(s)
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}
func optionalField(out *Object, key string, value any) {
	if value != nil {
		out.Set(key, value)
	}
}
func nonemptyField(out *Object, key string, value any) {
	if value != nil && value != "" {
		out.Set(key, value)
	}
}
func checked(value any, err error) any {
	if err != nil {
		panic(err)
	}
	return value
}
func schedulePolicy(v any) any {
	if nullish(v) {
		return nil
	}
	o := object(v)
	if o == nil {
		invalid("schedulePolicy must be an object")
	}
	knownKeys(o, "staleAfterSeconds runWhen priority", "schedulePolicy")
	out := j.New()
	setNumber := func(name string, min, max float64) {
		if n, ok := j.Number(o.Get(name)).(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
			out.Set(name, math.Max(min, math.Min(max, math.Trunc(n))))
		}
	}
	setNumber("staleAfterSeconds", 0, 365*24*60*60)
	if defined(o, "runWhen") {
		v := o.Get("runWhen")
		if v != "idle" && v != "immediate" {
			invalid(`schedulePolicy.runWhen must be "idle" or "immediate"`)
		}
		out.Set("runWhen", v)
	}
	setNumber("priority", -1000, 1000)
	if len(out.Keys()) == 0 {
		return nil
	}
	return out
}
func stepConfig(kind string, v any) *Object {
	o := object(v)
	if o == nil {
		invalid("config must be an object")
	}
	out := j.New()
	field := "command"
	if kind == "prompt" || kind == "magi" {
		field = "prompt"
	}
	if kind == "tool" {
		field = "tool"
	}
	out.Set(field, requiredString(coalesce(o.Get(field), ""), "config."+field))
	if kind == "tool" && !nullish(o.Get("args")) {
		if object(o.Get("args")) == nil {
			invalid("config.args must be an object")
		}
		out.Set("args", o.Get("args"))
	}
	if kind == "shell" {
		nonemptyField(out, "cwd", optionalString(o.Get("cwd"), "config.cwd"))
	}
	optionalField(out, "outputType", choice(o.Get("outputType"), "config.outputType", nil, "text", "json"))
	return out
}
func validateSteps(v any, context string) []any {
	a, ok := v.([]any)
	if !ok {
		invalid("%s must be an array", context)
	}
	out := []any{}
	for i, v := range a {
		out = append(out, validateStep(v, fmt.Sprintf("%s[%d]", context, i)))
	}
	return out
}
func validateStep(v any, context string) *Object {
	o := object(v)
	if o == nil {
		invalid("%s must be an object", context)
	}
	kind := text(o.Get("type"))
	common := "id label dependsOn timeout resumePolicy idempotencyKey type "
	switch kind {
	case "prompt", "magi", "shell", "tool":
		knownKeys(o, common+"config", context)
	case "orchestrator":
		knownKeys(o, common+"file", context)
	case "condition":
		knownKeys(o, common+"question yes no", context)
	case "loop":
		knownKeys(o, common+"stepId itemsFrom parseAs concurrency body", context)
	case "until":
		knownKeys(o, common+"condition stopStepId stopPath stopEquals maxIterations body", context)
	default:
		invalid(`%s.type must be "prompt", "magi", "shell", "tool", "orchestrator", "condition", "loop", or "until"`, context)
	}
	// Loop/until source checks precede base validation in the original API.
	var source, items, condition, stop any
	if kind == "loop" {
		source = optionalString(o.Get("stepId"), context+".stepId")
		items = optionalString(o.Get("itemsFrom"), context+".itemsFrom")
		if items != nil {
			items = j.Trim(text(items))
			if items == "" {
				items = nil
			}
		}
		if (source != nil) == (items != nil) {
			invalid("%s must set exactly one of stepId or itemsFrom", context)
		}
	}
	if kind == "until" {
		condition = optionalString(o.Get("condition"), context+".condition")
		stop = optionalString(o.Get("stopStepId"), context+".stopStepId")
		if condition != nil && stop != nil {
			invalid("%s must set condition or stopStepId, not both", context)
		}
		if condition == nil && stop == nil {
			invalid("%s must set condition or stopStepId", context)
		}
		value := o.Get("stopEquals")
		if !nullish(value) {
			switch value.(type) {
			case string, float64, bool:
			default:
				invalid("%s.stopEquals must be a string, number, boolean, or null", context)
			}
		}
		if stop != nil && !defined(o, "stopEquals") {
			invalid("%s.stopEquals is required when stopStepId is set", context)
		}
		if stop == nil && (defined(o, "stopPath") || defined(o, "stopEquals")) {
			invalid("%s.stopPath and %s.stopEquals require stopStepId", context, context)
		}
	}
	out := j.New("id", validID(o.Get("id"), context+".id"))
	nonemptyField(out, "label", optionalString(o.Get("label"), context+".label"))
	if deps := stringArray(o.Get("dependsOn"), context+".dependsOn"); len(deps) > 0 {
		out.Set("dependsOn", deps)
	}
	if defined(o, "timeout") {
		v := o.Get("timeout")
		timeout := float64(0)
		if !nullish(v) && v != "" {
			timeout = numeric(v, context+".timeout", 0, 3600)
		}
		out.Set("timeout", timeout)
	}
	optionalField(out, "resumePolicy", choice(o.Get("resumePolicy"), context+".resumePolicy", nil, "auto", "idempotent", "non_resumable"))
	nonemptyField(out, "idempotencyKey", optionalString(o.Get("idempotencyKey"), context+".idempotencyKey"))
	out.Set("type", kind)
	switch kind {
	case "prompt", "magi", "shell", "tool":
		out.Set("config", stepConfig(kind, coalesce(o.Get("config"), j.New())))
	case "orchestrator":
		out.Set("file", requiredString(coalesce(o.Get("file"), ""), context+".file"))
	case "condition":
		out.Set("question", requiredString(coalesce(o.Get("question"), ""), context+".question"))
		out.Set("yes", validateSteps(coalesce(o.Get("yes"), []any{}), context+".yes"))
		out.Set("no", validateSteps(coalesce(o.Get("no"), []any{}), context+".no"))
	case "loop":
		if source != nil {
			out.Set("stepId", validID(source, context+".stepId"))
		}
		optionalField(out, "itemsFrom", items)
		out.Set("parseAs", choice(o.Get("parseAs"), context+".parseAs", "json-array", "lines", "json-array"))
		out.Set("concurrency", coalesce(optionalInt(o.Get("concurrency"), context+".concurrency", 1, 100), undefined))
		out.Set("body", validateSteps(coalesce(o.Get("body"), []any{}), context+".body"))
	case "until":
		optionalField(out, "condition", condition)
		if stop != nil {
			out.Set("stopStepId", validID(stop, context+".stopStepId"))
			if defined(o, "stopPath") {
				out.Set("stopPath", coalesce(optionalString(o.Get("stopPath"), context+".stopPath"), ""))
			}
			out.Set("stopEquals", o.Get("stopEquals"))
		}
		out.Set("maxIterations", coalesce(optionalInt(o.Get("maxIterations"), context+".maxIterations", 1, 100), float64(10)))
		out.Set("body", validateSteps(coalesce(o.Get("body"), []any{}), context+".body"))
	}
	return out
}
func validateDefinition(v any) *Object {
	o := object(v)
	if o == nil {
		invalid("Playbook payload must be an object")
	}
	knownKeys(o, "id name description tags runAs verbatimInputs enabled schedule cwd statePath schedulePolicy steps playbookDir format", "playbook")
	steps := []any{}
	if o.Has("steps") {
		steps = validateSteps(o.Get("steps"), "steps")
	}
	id := validID(o.Get("id"), "id")
	name := j.Trim(requiredString(o.Get("name"), "name"))
	if name == "" {
		name = "Untitled playbook"
	}
	enabled := validBool(coalesce(o.Get("enabled"), false), "enabled")
	var schedule any
	if v := o.Get("schedule"); !nullish(v) && v != "" {
		s := j.Trim(requiredString(v, "schedule"))
		if s != "" {
			schedule = s
		}
	}
	out := j.New("id", id, "name", name, "enabled", enabled, "schedule", schedule, "steps", steps)
	nonemptyField(out, "description", optionalString(o.Get("description"), "description"))
	if tags := stringArray(o.Get("tags"), "tags"); len(tags) > 0 {
		out.Set("tags", tags)
	}
	optionalField(out, "runAs", checked(runAs(coalesce(o.Get("runAs"), nil))))
	if defined(o, "verbatimInputs") {
		if o.Get("verbatimInputs") == nil {
			invalid("verbatimInputs must be an array of input names")
		}
		out.Set("verbatimInputs", checked(verbatimInputs(j.New("verbatimInputs", o.Get("verbatimInputs")))))
	}
	for _, key := range []string{"cwd", "statePath"} {
		if v := optionalString(o.Get(key), key); v != nil {
			nonemptyField(out, key, j.Trim(text(v)))
		}
	}
	optionalField(out, "schedulePolicy", schedulePolicy(o.Get("schedulePolicy")))
	if v := optionalString(o.Get("playbookDir"), "playbookDir"); v != nil {
		nonemptyField(out, "playbookDir", j.Trim(text(v)))
	}
	return out
}
func walkSteps(steps []any, visit func(*Object)) {
	for _, v := range steps {
		o := object(v)
		visit(o)
		switch o.Get("type") {
		case "condition":
			walkSteps(array(o.Get("yes")), visit)
			walkSteps(array(o.Get("no")), visit)
		case "loop", "until":
			walkSteps(array(o.Get("body")), visit)
		}
	}
}
func lintDefinition(v *Object) *Object {
	errors := []any{}
	steps := []*Object{}
	ids := map[string]bool{}
	byID := map[string]*Object{}
	walkSteps(array(v.Get("steps")), func(o *Object) { steps = append(steps, o) })
	for _, step := range steps {
		id := text(step.Get("id"))
		if ids[id] {
			errors = append(errors, fmt.Sprintf("Duplicate step id %q", id))
		}
		ids[id] = true
		byID[id] = step
	}
	for _, step := range steps {
		id := text(step.Get("id"))
		for _, v := range array(step.Get("dependsOn")) {
			dep := text(v)
			if dep == id {
				errors = append(errors, fmt.Sprintf("Step %q cannot depend on itself", id))
			} else if !ids[dep] {
				errors = append(errors, fmt.Sprintf("Step %q depends on missing step %q", id, dep))
			}
		}
		if step.Get("type") == "loop" && truthy(step.Get("stepId")) && !ids[text(step.Get("stepId"))] {
			errors = append(errors, fmt.Sprintf("Loop %q references missing source step %q", id, text(step.Get("stepId"))))
		}
		if step.Get("type") == "until" && truthy(step.Get("stopStepId")) {
			nested := map[string]bool{}
			walkSteps(array(step.Get("body")), func(o *Object) { nested[text(o.Get("id"))] = true })
			if !nested[text(step.Get("stopStepId"))] {
				errors = append(errors, fmt.Sprintf("Until %q references missing body stop step %q", id, text(step.Get("stopStepId"))))
			}
		}
	}
	visiting, visited := map[string]bool{}, map[string]bool{}
	var visit func(string, []string)
	visit = func(id string, path []string) {
		if visited[id] {
			return
		}
		if visiting[id] {
			errors = append(errors, "Playbook dependency cycle: "+strings.Join(append(path, id), " -> "))
			return
		}
		step := byID[id]
		if step == nil {
			return
		}
		visiting[id] = true
		for _, v := range array(step.Get("dependsOn")) {
			visit(text(v), append(append([]string{}, path...), id))
		}
		delete(visiting, id)
		visited[id] = true
	}
	for _, step := range steps {
		visit(text(step.Get("id")), nil)
	}
	return j.New("ok", len(errors) == 0, "errors", errors, "warnings", []any{})
}
