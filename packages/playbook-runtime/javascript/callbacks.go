package javascript

import (
	"context"
	"fmt"
	"strconv"

	"github.com/aristath/go-storage/jsonvalue"
	"github.com/dop251/goja"
)

func jsString(value goja.Value) string {
	if text, ok := value.(goja.String); ok {
		units := make([]uint16, text.Length())
		for i := range units {
			units[i] = text.CharAt(i)
		}
		return jsonvalue.FromUnits(units)
	}
	return value.String()
}

// wire retains undefined separately from null, matching the existing native
// interpretation boundary. It deliberately does not invoke object.toJSON.
func (r *execution) wire(value goja.Value, path []any, missing *[][]any, ancestors map[*goja.Object]bool) (any, error) {
	if value == nil || goja.IsUndefined(value) {
		*missing = append(*missing, append([]any{}, path...))
		return nil, nil
	}
	if goja.IsNull(value) {
		return nil, nil
	}
	if text, ok := value.(goja.String); ok {
		return jsString(text), nil
	}
	if object, ok := value.(*goja.Object); ok {
		if _, isFunction := goja.AssertFunction(value); isFunction {
			*missing = append(*missing, append([]any{}, path...))
			return nil, nil
		}
		if ancestors[object] {
			return nil, fmt.Errorf("Playbook interpretation requires an acyclic value")
		}
		ancestors[object] = true
		defer delete(ancestors, object)
		if object.ClassName() == "Array" {
			array := make([]any, int(object.Get("length").ToInteger()))
			for i := range array {
				item, err := r.wire(object.Get(strconv.Itoa(i)), appendPath(path, float64(i)), missing, ancestors)
				if err != nil {
					return nil, err
				}
				array[i] = item
			}
			return array, nil
		}
		entries, err := r.entries(goja.Undefined(), object)
		if err != nil {
			return nil, err
		}
		array := entries.ToObject(r.vm)
		out := jsonvalue.New()
		for i := 0; i < int(array.Get("length").ToInteger()); i++ {
			entry := array.Get(strconv.Itoa(i)).ToObject(r.vm)
			key := jsString(entry.Get("0"))
			item, err := r.wire(entry.Get("1"), appendPath(path, key), missing, ancestors)
			if err != nil {
				return nil, err
			}
			out.Set(key, item)
		}
		return out, nil
	}
	switch scalar := value.Export().(type) {
	case bool:
		return scalar, nil
	case float64, int64, int32, int:
		return value.ToFloat(), nil
	default:
		return nil, fmt.Errorf("Playbook callback cannot encode %s", value.ExportType())
	}
}

func appendPath(path []any, key any) []any { return append(append([]any{}, path...), key) }

func (r *execution) prepareCall(method string, arguments []goja.Value) (Arguments, error) {
	request := Arguments{Args: make([]any, len(arguments)), Env: map[string]any{}}
	for _, key := range r.env.Keys() {
		value := r.env.Get(key)
		if value == nil || goja.IsUndefined(value) {
			request.Env[key] = nil
		} else {
			request.Env[key] = jsString(value)
		}
	}
	for i, arg := range arguments {
		// Prompt templates enumerate context and serialize each value separately;
		// invoking context.toJSON as a whole would change the template variables.
		if i == 1 && (method == "prompt" || method == "magi") && arg != nil && !goja.IsUndefined(arg) && !goja.IsNull(arg) {
			options := arg.ToObject(r.vm)
			context := options.Get("context")
			if context != nil && !goja.IsUndefined(context) && !goja.IsNull(context) && context.ToBoolean() {
				entries, err := r.entries(goja.Undefined(), context)
				if err != nil {
					return request, err
				}
				array := entries.ToObject(r.vm)
				for k := 0; k < int(array.Get("length").ToInteger()); k++ {
					entry := array.Get(strconv.Itoa(k)).ToObject(r.vm)
					value := entry.Get("1")
					item := ContextEntry{Key: jsString(entry.Get("0"))}
					if _, ok := value.(goja.String); ok {
						text := jsString(value)
						item.Value = &text
					} else {
						text, err := r.stringify(value)
						if err != nil {
							return request, err
						}
						if text != "undefined" {
							item.Value = &text
						}
					}
					request.Context = append(request.Context, item)
				}
			}
			copy := r.vm.NewObject()
			for _, key := range options.Keys() {
				if key != "context" {
					_ = copy.Set(key, options.Get(key))
				}
			}
			arg = copy
		}
		if method == "finish" && i == 0 {
			// This is the existing encodePlaybookResult JSON boundary, including
			// custom toJSON behavior; undefined remains absent in its envelope.
			envelope := r.vm.NewObject()
			_ = envelope.Set("result", arg)
			text, err := r.stringify(envelope)
			if err != nil {
				return request, err
			}
			value, err := jsonvalue.Decode([]byte(text))
			if err != nil {
				return request, err
			}
			object := value.(*jsonvalue.Object)
			if object.Has("result") {
				request.Args[i] = object.Get("result")
			} else {
				request.Missing = append(request.Missing, []any{float64(i)})
			}
			continue
		}
		value, err := r.wire(arg, []any{float64(i)}, &request.Missing, map[*goja.Object]bool{})
		if err != nil {
			return request, err
		}
		request.Args[i] = value
	}
	return request, nil
}

func (r *execution) prepareOnLoop(ctx context.Context, method string, arguments []goja.Value) (Arguments, error) {
	if err := ctx.Err(); err != nil {
		return Arguments{}, err
	}
	if err := r.ctx.Err(); err != nil {
		return Arguments{}, err
	}
	type reply struct {
		data Arguments
		err  error
	}
	finished := make(chan reply, 1)
	if !r.loop.RunOnLoop(func(vm *goja.Runtime) {
		result := reply{}
		if result.err = ctx.Err(); result.err == nil {
			result.err = r.ctx.Err()
		}
		if result.err == nil {
			if err := inRuntime(vm, func() { result.data, result.err = r.prepareCall(method, arguments) }); err != nil {
				result.err = err
			}
		}
		finished <- result
	}) {
		return Arguments{}, fmt.Errorf("playbook JavaScript runtime has stopped")
	}
	select {
	case result := <-finished:
		return result.data, result.err
	case <-ctx.Done():
		return Arguments{}, ctx.Err()
	case <-r.ctx.Done():
		return Arguments{}, r.ctx.Err()
	}
}
