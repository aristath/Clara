package javascript

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io/fs"
	"math"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/aristath/go-storage"
	"github.com/dop251/goja"
	"github.com/dop251/goja_nodejs/buffer"
	"github.com/dop251/goja_nodejs/console"
	"github.com/dop251/goja_nodejs/require"
	"github.com/evanw/esbuild/pkg/api"
)

func resolveModule(base, name string) string {
	path := filepath.Join(base, filepath.FromSlash(name))
	if filepath.IsAbs(name) {
		path = name
	}
	if canonical, err := storage.CanonicalPath(path); err == nil {
		return canonical
	}
	return path
}

func loadModule(filename string) ([]byte, error) {
	data, err := storage.ReadFile(filename)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrInvalid) {
		return nil, require.ModuleFileDoesNotExistError
	}
	if err != nil {
		if info, statErr := storage.Stat(filename); statErr == nil && info.IsDir() {
			return nil, require.ModuleFileDoesNotExistError
		}
		return nil, err
	}
	if filepath.Ext(filename) != ".mjs" {
		return data, nil
	}
	location, _ := json.Marshal((&url.URL{Scheme: "file", Path: filename}).String())
	transformed := api.Transform(string(data), api.TransformOptions{
		Sourcefile: filename, Loader: api.LoaderJS, Format: api.FormatCommonJS,
		Target: api.ES2022, Sourcemap: api.SourceMapInline,
		Define: map[string]string{"import.meta.url": string(location)},
	})
	if len(transformed.Errors) > 0 {
		return nil, fmt.Errorf("%s: %s", filename, transformed.Errors[0].Text)
	}
	return transformed.Code, nil
}

func (r *execution) registerModules() {
	for name, loader := range map[string]require.ModuleLoader{"fs": r.fsModule, "path": r.pathModule, "crypto": r.cryptoModule, "child_process": r.childProcessModule} {
		r.registry.RegisterNativeModule(name, loader)
		r.registry.RegisterNativeModule("node:"+name, loader)
	}
	loader := console.RequireWithPrinter(modulePrinter{r})
	r.registry.RegisterNativeModule("console", loader)
	r.registry.RegisterNativeModule("node:console", loader)
}

type modulePrinter struct{ execution *execution }

func (p modulePrinter) Log(text string)   { p.execution.output("stdout", text+"\n") }
func (p modulePrinter) Warn(text string)  { p.execution.output("stderr", text+"\n") }
func (p modulePrinter) Error(text string) { p.execution.output("stderr", text+"\n") }

func (r *execution) path(value goja.Value) string {
	if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
		panic(r.vm.NewTypeError("file path is missing"))
	}
	path, err := fileURL(value)
	jsError(r.vm, err)
	if path == "" {
		return path
	}
	if !filepath.IsAbs(path) {
		// Raw filesystem paths retain kernel symlink/.. and trailing-slash
		// behavior. path.join/resolve perform lexical cleaning when requested.
		path = r.options.CWD + string(os.PathSeparator) + path
	}
	return path
}

func encoding(value goja.Value) string {
	if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
		return ""
	}
	if object, ok := value.(*goja.Object); ok {
		value = object.Get("encoding")
		if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
			return ""
		}
	}
	return value.String()
}

func (r *execution) fsModule(vm *goja.Runtime, module *goja.Object) {
	exports := module.Get("exports").ToObject(vm)
	_ = exports.Set("readFileSync", func(call goja.FunctionCall) goja.Value {
		data, err := storage.ReadFile(r.path(call.Argument(0)))
		jsError(vm, err)
		return r.bytesValue(data, encoding(call.Argument(1)))
	})
	for name, write := range map[string]func(string, []byte, fs.FileMode) (bool, error){
		"writeFileSync":  storage.WriteContents,
		"appendFileSync": storage.AppendContents,
	} {
		_ = exports.Set(name, func(call goja.FunctionCall) goja.Value {
			data := buffer.DecodeBytes(vm, call.Argument(1), vm.ToValue(encoding(call.Argument(2))))
			_, err := write(r.path(call.Argument(0)), data, 0o666)
			jsError(vm, err)
			return goja.Undefined()
		})
	}
	_ = exports.Set("existsSync", func(call goja.FunctionCall) goja.Value {
		_, err := storage.Stat(r.path(call.Argument(0)))
		return vm.ToValue(err == nil)
	})
	_ = exports.Set("mkdirSync", func(call goja.FunctionCall) goja.Value {
		path := r.path(call.Argument(0))
		recursive := optionBool(vm, call.Argument(1), "recursive")
		var err error
		if recursive {
			err = storage.MkdirAll(path, 0o777)
		} else {
			err = storage.Mkdir(path, 0o777)
		}
		jsError(vm, err)
		return goja.Undefined()
	})
	_ = exports.Set("rmSync", func(call goja.FunctionCall) goja.Value {
		path := r.path(call.Argument(0))
		force := optionBool(vm, call.Argument(1), "force")
		if !force {
			_, err := storage.Lstat(path)
			jsError(vm, err)
		}
		var err error
		if optionBool(vm, call.Argument(1), "recursive") {
			err = storage.RemoveTree(path)
		} else {
			err = storage.Remove(path)
		}
		if force && errors.Is(err, fs.ErrNotExist) {
			err = nil
		}
		jsError(vm, err)
		return goja.Undefined()
	})
}

func optionBool(vm *goja.Runtime, value goja.Value, key string) bool {
	if value == nil || goja.IsUndefined(value) || goja.IsNull(value) {
		return false
	}
	property := value.ToObject(vm).Get(key)
	return property != nil && property.ToBoolean()
}

func (r *execution) pathModule(vm *goja.Runtime, module *goja.Object) {
	exports := module.Get("exports").ToObject(vm)
	_ = exports.Set("join", func(call goja.FunctionCall) goja.Value {
		parts := make([]string, len(call.Arguments))
		for i, value := range call.Arguments {
			parts[i] = value.String()
		}
		result := filepath.Join(parts...)
		if result == "" {
			return vm.ToValue(".")
		}
		return vm.ToValue(result)
	})
	_ = exports.Set("resolve", func(call goja.FunctionCall) goja.Value {
		parts := []string{r.options.CWD}
		for _, value := range call.Arguments {
			part := value.String()
			if filepath.IsAbs(part) {
				parts = nil
			}
			parts = append(parts, part)
		}
		return vm.ToValue(filepath.Join(parts...))
	})
	_ = exports.Set("basename", func(call goja.FunctionCall) goja.Value {
		value := call.Argument(0).String()
		if value == "" || strings.Trim(value, "/") == "" {
			return vm.ToValue("")
		}
		result := filepath.Base(value)
		if !goja.IsUndefined(call.Argument(1)) {
			result = strings.TrimSuffix(result, call.Argument(1).String())
		}
		return vm.ToValue(result)
	})
}

func (r *execution) cryptoModule(vm *goja.Runtime, module *goja.Object) {
	exports := module.Get("exports").ToObject(vm)
	_ = exports.Set("createHash", func(call goja.FunctionCall) goja.Value {
		var digest hash.Hash
		switch strings.ToLower(call.Argument(0).String()) {
		case "sha256", "sha-256":
			digest = sha256.New()
		default:
			panic(vm.NewTypeError("unsupported hash: " + call.Argument(0).String()))
		}
		object := vm.NewObject()
		_ = object.Set("update", func(call goja.FunctionCall) goja.Value {
			_, _ = digest.Write(buffer.DecodeBytes(vm, call.Argument(0), call.Argument(1)))
			return object
		})
		_ = object.Set("digest", func(call goja.FunctionCall) goja.Value {
			data := digest.Sum(nil)
			if goja.IsUndefined(call.Argument(0)) {
				return r.bytesValue(data, "")
			}
			return r.bytesValue(data, call.Argument(0).String())
		})
		return object
	})
	_ = exports.Set("randomInt", func(call goja.FunctionCall) goja.Value {
		for _, value := range call.Arguments {
			number := value.ToFloat()
			if math.IsNaN(number) || math.IsInf(number, 0) || math.Trunc(number) != number || math.Abs(number) > 9007199254740991 {
				panic(vm.NewTypeError("randomInt requires finite safe integer boundaries"))
			}
		}
		minimum, maximum := int64(0), call.Argument(0).ToInteger()
		if !goja.IsUndefined(call.Argument(1)) {
			minimum, maximum = maximum, call.Argument(1).ToInteger()
		}
		if maximum <= minimum {
			panic(vm.NewTypeError("randomInt requires max greater than min"))
		}
		number, err := rand.Int(rand.Reader, big.NewInt(maximum-minimum))
		jsError(vm, err)
		return vm.ToValue(minimum + number.Int64())
	})
}
