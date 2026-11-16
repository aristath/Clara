package javascript

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"syscall"

	"github.com/aristath/go-storage/jsonvalue"
	"github.com/dop251/goja"
	"github.com/dop251/goja_nodejs/buffer"
	"github.com/dop251/goja_nodejs/require"
	jsurl "github.com/dop251/goja_nodejs/url"
	"golang.org/x/sys/unix"
)

func (r *execution) stringify(value goja.Value) (string, error) {
	fn, ok := goja.AssertFunction(r.vm.Get("JSON").ToObject(r.vm).Get("stringify"))
	if !ok {
		return "", fmt.Errorf("JSON.stringify is not callable")
	}
	encoded, err := fn(goja.Undefined(), value)
	if err != nil {
		return "", err
	}
	return encoded.String(), nil
}

// toValue shares Clara's ordered JSON and UTF-16 contract rather than exporting
// strings through Go's replacement of unpaired surrogate code units.
func (r *execution) toValue(value any) goja.Value {
	vm := r.vm
	switch value := value.(type) {
	case string:
		return goja.StringFromUTF16(jsonvalue.CodeUnits(value))
	case *jsonvalue.Object:
		object := vm.NewObject()
		for _, key := range value.Keys() {
			descriptor := vm.NewObject()
			_ = descriptor.Set("value", r.toValue(value.Get(key)))
			_ = descriptor.Set("writable", true)
			_ = descriptor.Set("enumerable", true)
			_ = descriptor.Set("configurable", true)
			if _, err := r.define(goja.Undefined(), object, r.toValue(key), descriptor); err != nil {
				panic(err)
			}
		}
		return object
	case []any:
		values := make([]any, len(value))
		for i, item := range value {
			values[i] = r.toValue(item)
		}
		return vm.NewArray(values...)
	default:
		return vm.ToValue(value)
	}
}

func (r *execution) installValues() error {
	vm := r.vm
	r.define, _ = goja.AssertFunction(vm.Get("Object").ToObject(vm).Get("defineProperty"))
	r.entries, _ = goja.AssertFunction(vm.Get("Object").ToObject(vm).Get("entries"))
	r.then, _ = goja.AssertFunction(vm.Get("Promise").ToObject(vm).Get("prototype").ToObject(vm).Get("then"))
	syntaxError, _ := goja.AssertConstructor(vm.Get("SyntaxError"))
	// Goja's JSON decoder otherwise loses lone UTF-16 surrogates. Reuse Clara's
	// decoder, leaving JavaScript responsible for reviver traversal semantics.
	_ = vm.Set("__claraParseJSON", func(call goja.FunctionCall) goja.Value {
		raw := jsString(call.Argument(0))
		value, err := jsonvalue.Decode([]byte(raw))
		if err != nil {
			exception, _ := syntaxError(nil, vm.ToValue(jsonvalue.JSONSyntaxError(raw)))
			panic(exception)
		}
		return r.toValue(value)
	})
	_, err := vm.RunString(`{
		const parse = __claraParseJSON;
		const define=Object.defineProperty, keys=Object.keys, array=Array.isArray, from=Array.from, text=String;
		JSON.parse = function(input, reviver) {
			const value = parse(text(input));
			if (typeof reviver !== 'function') return value;
			function visit(holder, key) {
				const item = holder[key];
				if (item !== null && typeof item === 'object') {
					const names = array(item) ? from({length:item.length},(_,i)=>text(i)) : keys(item);
					for (const k of names) {
						const next = visit(item,k);
						if (next === undefined) delete item[k];
						else define(item,k,{value:next,writable:true,enumerable:true,configurable:true});
					}
				}
				return reviver.call(holder,key,item);
			}
			return visit({'':value},'');
		};
		delete globalThis.__claraParseJSON;
	}`)
	if err != nil {
		return err
	}
	r.parseJSON, _ = goja.AssertFunction(vm.Get("JSON").ToObject(vm).Get("parse"))
	jsurl.Enable(vm)
	original, _ := goja.AssertConstructor(vm.Get("URL"))
	prototype := vm.Get("URL").ToObject(vm).Get("prototype")
	constructor := vm.ToValue(func(call goja.ConstructorCall) *goja.Object {
		input := call.Argument(0).String()
		if !goja.IsUndefined(call.Argument(1)) {
			base, err := url.Parse(call.Argument(1).String())
			if err != nil || !base.IsAbs() {
				panic(vm.NewTypeError("Invalid base URL"))
			}
			reference, err := url.Parse(input)
			if err != nil {
				panic(vm.NewTypeError("Invalid URL"))
			}
			// Resolve the unmodified relative reference: upstream URL's constructor
			// normalizes it to an absolute path before combining it with the base.
			input = base.ResolveReference(reference).String()
		}
		result, err := original(nil, vm.ToValue(input))
		if err != nil {
			panic(err)
		}
		return result
	}).ToObject(vm)
	_ = constructor.Set("prototype", prototype)
	_ = vm.Set("URL", constructor)
	_ = require.Require(vm, "url").ToObject(vm).Set("URL", constructor)
	return nil
}

func (r *execution) bytesValue(data []byte, encoding string) goja.Value {
	if encoding == "" {
		return r.buffer.WrapBytes(data)
	}
	codec := buffer.StringCodecByName(encoding)
	if codec == nil {
		panic(r.vm.NewTypeError("Unknown encoding: " + encoding))
	}
	return r.toValue(codec.Encode(data))
}

// Callable supplies Goja's normal execution boundary, including uncatchable
// interruptions. Raw event-loop jobs must not let a JS getter unwind the host.
func inRuntime(vm *goja.Runtime, fn func()) error {
	function, _ := goja.AssertFunction(vm.ToValue(func(goja.FunctionCall) goja.Value { fn(); return goja.Undefined() }))
	_, err := function(goja.Undefined())
	return err
}

func jsError(vm *goja.Runtime, err error) {
	if err != nil {
		panic(errorValue(vm, err))
	}
}

func errorValue(vm *goja.Runtime, err error) *goja.Object {
	value := vm.NewGoError(err)
	_ = value.Set("name", "Error")
	var uncertain interface{ OutcomeUnknown() bool }
	if errors.As(err, &uncertain) && uncertain.OutcomeUnknown() {
		_ = value.Set("outcomeUnknown", true)
	}
	var path *os.PathError
	var errno syscall.Errno
	if errors.As(err, &errno) {
		_ = value.Set("code", unix.ErrnoName(errno))
		_ = value.Set("errno", -int(errno))
	}
	if errors.As(err, &path) && errors.As(err, &errno) {
		code := unix.ErrnoName(errno)
		_ = value.Set("code", code)
		_ = value.Set("syscall", path.Op)
		_ = value.Set("path", path.Path)
		_ = value.Set("message", fmt.Sprintf("%s: %s, %s '%s'", code, errno.Error(), path.Op, path.Path))
	}
	return value
}

func fileURL(value goja.Value) (string, error) {
	if object, ok := value.(*goja.Object); ok {
		href := object.Get("href")
		if href != nil && !goja.IsUndefined(href) {
			parsed, err := url.Parse(href.String())
			if err != nil {
				return "", err
			}
			if parsed.Scheme != "file" || (parsed.Host != "" && parsed.Host != "localhost") {
				return "", fmt.Errorf("file URL requires a local file: %s", href)
			}
			return parsed.Path, nil
		}
	}
	return value.String(), nil
}
