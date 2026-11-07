package conversations

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

var workflowReviewers = []any{"magi-melchior", "magi-balthasar", "magi-caspar"}
var workflowDecimal = regexp.MustCompile(`(?i)^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$`)
var workflowPrompt = regexp.MustCompile(`\{\{(item(?:\.[\w.-]+)?|index|previous(?:\.[\w.-]+)?)\}\}`)

// JavaScript includes Unicode separators and BOM in \s; Go's shorthand is ASCII.
func workflowRegexp(pattern string) *regexp.Regexp {
	return regexp.MustCompile(strings.ReplaceAll(pattern, `\s`, `[\s\v\p{Zs}\p{Zl}\p{Zp}\x{feff}]`))
}

type workflowSyntax struct{ error }

func workflowFail(message string) { panic(workflowSyntax{fmt.Errorf("%s", message)}) }
func workflowField(errors *Object, key, field, fallback string) string {
	template := str(errors.Get(key))
	if template == "" {
		template = "{field}" + fallback
	}
	return strings.ReplaceAll(template, "{field}", field)
}
func workflowString(value any, field string, errors *Object) string {
	if !isString(value) {
		workflowFail(workflowField(errors, "string", field, " must be a string"))
	}
	if j.Trim(str(value)) == "" {
		workflowFail(workflowField(errors, "required", field, " is required"))
	}
	return str(value)
}
func workflowNumber(value any, field string, fallback float64, errors *Object) float64 {
	if value == nil || value == "" {
		return fallback
	}
	if text, ok := value.(string); ok && workflowDecimal.MatchString(j.Trim(text)) {
		value = j.Number(text)
	}
	if !isNumber(value) || math.IsNaN(num(value)) || math.IsInf(num(value), 0) {
		workflowFail(workflowField(errors, "number", field, " must be a finite number"))
	}
	return num(value)
}
func workflowInteger(value any, field string, fallback float64, errors *Object) float64 {
	n := workflowNumber(value, field, fallback, errors)
	if !safeInt(n) || n < 1 {
		workflowFail(field + " must be a positive integer")
	}
	return n
}
func workflowObject(value any, field string) *Object {
	if obj(value) == nil {
		workflowFail(field + " must be an object")
	}
	return obj(value)
}

func workflowParse(name string, args, errors *Object) *Object {
	kind := name
	switch name {
	case "spawn_clara_agent", "consult_magi":
		kind = "agent"
	case "foreach", "repeat":
	default:
		workflowFail("Unknown workflow tool")
	}
	raw := args
	if kind != "agent" {
		raw = workflowObject(args.Get("body"), "body")
	}
	if kind == "agent" && raw.Has("tool") {
		workflowFail(name + " requires a prompt")
	}
	var body *Object
	if raw.Has("tool") && !raw.Has("prompt") {
		arguments := raw.Get("args")
		if arguments == nil {
			arguments = New()
		}
		body = New("tool", workflowString(raw.Get("tool"), "body.tool", errors), "args", workflowObject(arguments, "body.args"))
	} else if raw.Has("prompt") && !raw.Has("tool") {
		body = New("prompt", workflowString(raw.Get("prompt"), "prompt", errors))
		for _, field := range []string{"reasoning_effort", "agent", "system_prompt"} {
			if raw.Has(field) {
				body.Set(field, workflowString(raw.Get(field), field, errors))
			}
		}
	} else {
		workflowFail("body must contain either tool or prompt")
	}
	if name == "consult_magi" {
		arguments := New("prompt", body.Get("prompt"))
		if body.Has("reasoning_effort") {
			arguments.Set("reasoning_effort", body.Get("reasoning_effort"))
		}
		arguments.Set("agent", New("$loop", "item"))
		return New("kind", "magi", "body", New("tool", "spawn_agent", "args", arguments), "items", append(append([]any{}, workflowReviewers...), "magi"), "limit", 4, "concurrency", 1, "onError", "continue", "intervalMs", 0)
	}
	items := []any{nil}
	if kind == "foreach" {
		var ok bool
		items, ok = args.Get("items").([]any)
		if !ok {
			workflowFail("items must be an array")
		}
	}
	var until *Object
	if args.Has("until") {
		until = workflowObject(args.Get("until"), "until")
	}
	if kind == "repeat" && until != nil && args.Has("count") {
		workflowFail("Use either count or until, not both")
	}
	if until != nil && !until.Has("equals") {
		workflowFail("until.equals is required")
	}
	limit := float64(len(items))
	if kind == "repeat" {
		field := "count"
		if until != nil {
			field = "max_iterations"
		}
		limit = workflowInteger(args.Get(field), field, math.NaN(), errors)
	}
	concurrency := float64(1)
	if kind == "foreach" {
		concurrency = workflowInteger(args.Get("concurrency"), "concurrency", 1, errors)
	}
	if concurrency > 64 {
		workflowFail("concurrency must be at most 64")
	}
	if concurrency > 1 && (strings.Contains(string(Encode(body)), `"$loop":"previous`) || strings.Contains(str(body.Get("prompt")), "{{previous")) {
		workflowFail("previous requires sequential execution (concurrency: 1)")
	}
	if args.Has("on_error") && args.Get("on_error") != "stop" && args.Get("on_error") != "continue" {
		workflowFail("on_error must be stop or continue")
	}
	seconds := workflowNumber(args.Get("interval_seconds"), "interval_seconds", 0, errors)
	if seconds < 0 || math.IsInf(seconds*1000, 0) {
		workflowFail("interval_seconds must be a finite nonnegative duration")
	}
	spec := New("kind", kind, "body", body, "items", items, "limit", limit, "concurrency", concurrency, "onError", "stop", "intervalMs", seconds*1000)
	if args.Get("on_error") == "continue" {
		spec.Set("onError", "continue")
	}
	if until != nil {
		spec.Set("until", New("path", workflowString(until.Get("path"), "until.path", errors), "equals", until.Get("equals")))
	}
	return spec
}

func workflowPath(value any, path string) any {
	for _, key := range strings.Split(path, ".") {
		if object := obj(value); object != nil && object.Has(key) {
			value = object.Get(key)
			continue
		}
		if array, ok := value.([]any); ok {
			if key == "length" {
				value = float64(len(array))
				continue
			}
			index, err := strconv.Atoi(key)
			if err == nil && index >= 0 && index < len(array) && strconv.Itoa(index) == key {
				value = array[index]
				continue
			}
		}
		workflowFail("Missing loop value: " + path)
	}
	return value
}
func workflowSubstitute(value any, context *Object) any {
	if array, ok := value.([]any); ok {
		result := []any{}
		for _, item := range array {
			result = append(result, workflowSubstitute(item, context))
		}
		return result
	}
	if object := obj(value); object != nil {
		if len(object.Keys()) == 1 && isString(object.Get("$loop")) {
			return clone(workflowPath(context, str(object.Get("$loop"))))
		}
		result := New()
		for _, key := range object.Keys() {
			result.Set(key, workflowSubstitute(object.Get(key), context))
		}
		return result
	}
	return value
}
func workflowRender(prompt string, context *Object) string {
	return workflowPrompt.ReplaceAllStringFunc(prompt, func(match string) string {
		value := workflowPath(context, workflowPrompt.FindStringSubmatch(match)[1])
		if text, ok := value.(string); ok {
			return text
		}
		return string(Encode(value))
	})
}

// Pure interpretation uses the existing worker and shared JS value semantics.
// Only expected argument failures are converted; unexpected failures remain visible.
func workflowCalculate(command string, q *Object) (value any, err error) {
	defer func() {
		if failure := recover(); failure != nil {
			if syntax, ok := failure.(workflowSyntax); ok {
				err = syntax.error
			} else {
				panic(failure)
			}
		}
	}()
	switch command {
	case "parse":
		return workflowParse(str(q.Get("name")), obj(q.Get("args")), obj(q.Get("errors"))), nil
	case "path":
		return workflowPath(q.Get("value"), str(q.Get("path"))), nil
	case "substitute":
		return workflowSubstitute(q.Get("value"), obj(q.Get("context"))), nil
	case "render":
		return workflowRender(str(q.Get("prompt")), obj(q.Get("context"))), nil
	case "condition":
		until := obj(obj(q.Get("spec")).Get("until"))
		return until != nil && j.DeepEqual(workflowPath(q.Get("result"), str(until.Get("path"))), until.Get("equals")), nil
	case "split-execution":
		return workflowSplit(q.Get("args")), nil
	case "resources":
		return ExecutionResources(obj(q.Get("policy")), str(q.Get("userId"))), nil
	case "outputs":
		return workflowOutputs(arr(q.Get("results"))), nil
	case "magi":
		return workflowMagi(arr(q.Get("results"))), nil
	case "vote":
		return workflowMagiVote(str(q.Get("text"))), nil
	}
	return nil, fmt.Errorf("Unknown workflow interpretation operation")
}
func workflowRequest(q *Object) any {
	if _, err := j.DecodeSpecialNumbers(q, arr(q.Get("numbers"))); err != nil {
		return New("error", err.Error())
	}
	value, err := workflowCalculate(str(q.Get("command")), q)
	reply := New("value", value)
	if err != nil {
		reply.Set("error", err.Error())
	}
	safe, numbers := j.EncodeSpecialNumbers(reply)
	obj(safe).Set("numbers", numbers)
	return safe
}
