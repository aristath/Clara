package playbooks

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"math"
	"sort"
)

// Undefined is a host-language boundary value, distinct from an explicit JSON null.
type undefinedValue struct{}

var undefined = undefinedValue{}

func nullish(v any) bool { return v == nil || v == undefined }
func coalesce(v, d any) any {
	if nullish(v) {
		return d
	}
	return v
}
func defined(o *Object, key string) bool { return o.Has(key) && o.Get(key) != undefined }
func truthy(v any) bool {
	switch x := v.(type) {
	case nil, undefinedValue:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	}
	return true
}
func jsonText(v any) string            { return string(j.Encode(v)) }
func sliceText(s string, n int) string { return j.SliceUTF16(s, 0, n) }

// Syntax failures retain the offending text so the host can expose its native SyntaxError.
type syntaxFailure struct {
	raw   string
	cause error
}

func (e syntaxFailure) Error() string { return e.cause.Error() }
func parseJSON(s string) any {
	v, e := j.Decode([]byte(s))
	if e != nil {
		panic(syntaxFailure{s, e})
	}
	return v
}

func interpretationRequest(q *Object) (value any, err error) {
	defer func() {
		if failure := recover(); failure != nil {
			if e, ok := failure.(error); ok {
				err = e
			} else {
				err = fmt.Errorf("%v", failure)
			}
		}
	}()
	args := array(q.Get("args"))
	// Paths are out-of-band metadata; user objects never contain marker properties.
	for _, entry := range array(q.Get("missing")) {
		path := array(entry)
		var current any = args
		for i, key := range path {
			last := i == len(path)-1
			switch c := current.(type) {
			case []any:
				at := int(number(key))
				if last {
					c[at] = undefined
				} else {
					current = c[at]
				}
			case *Object:
				k := text(key)
				if last {
					c.Set(k, undefined)
				} else {
					current = c.Get(k)
				}
			}
		}
	}
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return undefined
	}
	switch text(q.Get("op")) {
	case "ensure-workspace":
		return nil, ensureExecutionWorkspace(text(arg(0)))
	case "runtime-user-directories":
		entries, err := storage.ReadDir(text(arg(0)))
		if err != nil {
			return nil, storageError("Playbook retention user inventory is unavailable", err)
		}
		users := []any{}
		for _, entry := range entries {
			if entry.IsDir() {
				users = append(users, entry.Name())
			}
		}
		return users, nil
	case "nested-invocation":
		return nestedInvocation(text(arg(0)), text(arg(1)), text(arg(2)), array(arg(3)))
	case "helper-checkpoint":
		return helperCheckpoint(text(arg(0)), text(arg(1)), arg(2), arg(3), arg(4) == true)
	case "helper-clear-intent":
		return arg(3) == false || (arg(0) == "run" && arg(1) != true && arg(2) != true), nil
	case "run-guard":
		return runGuard(object(arg(0)), object(arg(1))), nil
	case "queue-state":
		return queueState(object(arg(0)), object(arg(1))), nil
	case "read-text":
		data, err := storage.ReadFile(text(arg(0)))
		return j.UTF8(string(data)), err
	case "script-input":
		return scriptInput(arg(0), object(arg(1)), object(arg(2)))
	case "execution-start":
		return startExecution(object(arg(0)))
	case "execution-next":
		return nextExecution(object(arg(0)), object(arg(1)), false)
	case "execution-metadata":
		return executionMetadata(array(arg(0))), nil
	case "checkpoint-name":
		return checkpointName(text(arg(0)), arg(1), arg(2)), nil
	case "validate":
		return validateDefinition(arg(0)), nil
	case "run-as":
		return runAs(coalesce(arg(0), nil))
	case "verbatim":
		if arg(0) == undefined {
			return nil, nil
		}
		return verbatimInputs(j.New("verbatimInputs", arg(0)))
	case "lint":
		return lintDefinition(object(arg(0))), nil
	case "substitute":
		return substitute(text(arg(0)), pairMap(array(arg(1))), array(arg(2))), nil
	case "prompt-context":
		return promptContext(text(arg(0)), array(arg(1))), nil
	case "output":
		return normalizeOutput(text(arg(0))), nil
	case "items":
		return parseItems(text(arg(0)), text(arg(1))), nil
	case "yes-no":
		return yesNo(text(arg(0))), nil
	case "summary":
		return loopSummary(number(arg(0)), array(arg(1))), nil
	case "serialize-inputs":
		o, failure := NormalizeInputs(arg(0), "inputs")
		if failure != nil || o == nil {
			return nil, failure
		}
		out := j.New()
		for _, key := range o.Keys() {
			v := o.Get(key)
			s, ok := v.(string)
			if !ok {
				s = jsonText(v)
			}
			out.Set(key, s)
		}
		return out, nil
	case "tool-input":
		return toolInput(object(arg(0)), array(arg(1)), array(arg(2))), nil
	case "target":
		return executionTarget(object(arg(0))), nil
	case "step-summary":
		return stepSummary(object(arg(0))), nil
	case "until":
		return untilMet(object(arg(0)), array(arg(1))), nil
	case "loop-start":
		return loopStart(text(arg(0)), array(arg(1)), arg(2)), nil
	case "loop-body":
		return loopBody(array(arg(0)), text(arg(1)), text(arg(2)), object(arg(3))), nil
	case "hash":
		value, _, err := definitionContentHash(arg(0))
		return value, err
	}
	return nil, errors.New("Unknown playbook interpretation operation " + text(q.Get("op")))
}

// NormalizeInputs validates JSON inputs without serializing or opening a store.
func NormalizeInputs(value any, field string) (*Object, error) {
	if nullish(value) {
		return nil, nil
	}
	o := object(value)
	if o == nil {
		return nil, fmt.Errorf("%s must be an object", field)
	}
	if err := jsonValueError(o, field); err != nil {
		return nil, err
	}
	return o, nil
}
func jsonValueError(v any, path string) error {
	switch x := v.(type) {
	case nil, string, bool:
		return nil
	case float64:
		if !math.IsNaN(x) && !math.IsInf(x, 0) {
			return nil
		}
	case []any:
		for i, item := range x {
			if err := jsonValueError(item, fmt.Sprintf("%s.%d", path, i)); err != nil {
				return err
			}
		}
		return nil
	case *Object:
		for _, key := range x.Keys() {
			if err := jsonValueError(x.Get(key), path+"."+key); err != nil {
				return err
			}
		}
		return nil
	}
	return fmt.Errorf("%s must be a JSON value", path)
}

// Standard JSON omits undefined object fields. Reply metadata additionally retains
// those fields for synchronous host callers, without markers inside their data.
func compatibleValue(value any, path []any, missing *[]any) any {
	if value == undefined {
		if missing != nil {
			*missing = append(*missing, append([]any{}, path...))
		}
		return nil
	}
	switch v := value.(type) {
	case *Object:
		if v == nil {
			return nil
		}
		out := j.New()
		for _, key := range v.Keys() {
			if v.Get(key) == undefined && missing == nil {
				continue
			}
			out.Set(key, compatibleValue(v.Get(key), append(append([]any{}, path...), key), missing))
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = compatibleValue(item, append(append([]any{}, path...), float64(i)), missing)
		}
		return out
	}
	return value
}

func definitionContentHash(value any) (string, []any, error) {
	normalized := validateDefinition(value)
	content := j.New("id", normalized.Get("id"))
	if normalized.Has("cwd") {
		content.Set("cwd", normalized.Get("cwd"))
	}
	content.Set("steps", normalized.Get("steps"))
	if normalized.Get("runAs") == "caller" {
		content.Set("runAs", "caller")
	}
	if values := array(normalized.Get("verbatimInputs")); len(values) > 0 {
		values = append([]any{}, values...)
		sort.Slice(values, func(i, k int) bool { return j.CompareUTF16(text(values[i]), text(values[k])) })
		content.Set("verbatimInputs", values)
	}
	var sources []any
	if dir := text(normalized.Get("playbookDir")); dir != "" {
		var err error
		sources, err = sourceHashes(dir, "")
		if err != nil {
			return "", nil, err
		}
		content.Set("sources", sources)
	}
	return fmt.Sprintf("sha256:%x", sha256.Sum256(j.Encode(compatibleValue(content, nil, nil)))), sources, nil
}
