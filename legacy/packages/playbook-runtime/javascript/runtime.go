// Package javascript evaluates editable playbooks in the native execution host.
// The caller owns permissions, effects, receipts and publication; this package
// owns only JavaScript values, modules and the lifetime of one script invocation.
package javascript

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"

	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
	"github.com/dop251/goja"
	"github.com/dop251/goja_nodejs/buffer"
	jsconsole "github.com/dop251/goja_nodejs/console"
	"github.com/dop251/goja_nodejs/eventloop"
	"github.com/dop251/goja_nodejs/require"
)

// Call values use storage/jsonvalue's ordered, UTF-16-preserving representation.
// ID is allocated on the JS thread before dispatch, including concurrent calls.
type Call struct {
	ID, Method  string
	Recoverable bool
	// Prepare runs only after the native owner has ruled out cached replay.
	Prepare func(context.Context) (Arguments, error)
}

type Arguments struct {
	Args    []any
	Env     map[string]any // Strings, with nil retaining an explicit environment deletion.
	Missing [][]any
	Context []ContextEntry
}

// A nil context value is JavaScript undefined, not the text "null".
type ContextEntry struct {
	Key   string
	Value *string
}

type Options struct {
	Filename  string
	Directory string // Definition root injected as __dirname in the playbook body.
	CWD       string
	Env       map[string]string
	Playbook  any
	Args      []string
	// Module executes a standalone helper instead of an async playbook body.
	Module   bool
	Callback func(context.Context, Call) (any, error)
	Output   func(stream, text string)
	Spawn    func(context.Context, process.Command) (process.Output, error)
}

type ExitError struct{ Code int }

func (e *ExitError) Error() string { return fmt.Sprintf("Orchestrator exited with code %d", e.Code) }

type ScriptError struct {
	Message, Stack string
	unknown        bool
}

func (e *ScriptError) Error() string        { return e.Message }
func (e *ScriptError) OutcomeUnknown() bool { return e.unknown }

// Run keeps every JS access on its event loop. Cancellation can interrupt busy
// JavaScript, and admitted native calls settle before the invocation is released.
func Run(parent context.Context, options Options) error {
	if err := parent.Err(); err != nil {
		return err
	}
	cwd := options.CWD
	if !filepath.IsAbs(cwd) {
		base, err := filepath.Abs(".")
		if err != nil {
			return err
		}
		cwd = base + string(os.PathSeparator) + cwd
	}
	cwd, err := storage.CanonicalPath(cwd)
	if err != nil {
		return err
	}
	info, err := storage.Stat(cwd)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("JavaScript working directory is not a directory: %s", cwd)
	}
	options.CWD = cwd
	filename := options.Filename
	if !filepath.IsAbs(filename) {
		filename = filepath.Join(cwd, filename)
	}
	filename, err = filepath.Abs(filename)
	if err != nil {
		return err
	}
	options.Filename = filename
	if options.Directory == "" {
		options.Directory = filepath.Dir(filename)
	}
	source, err := storage.ReadFile(filename)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	r := &execution{ctx: ctx, options: options, exits: map[*goja.Object]int{}}
	r.registry = require.NewRegistry(require.WithLoader(loadModule), require.WithPathResolver(resolveModule))
	r.registerModules()
	r.loop = eventloop.NewEventLoop(eventloop.EnableConsole(false), eventloop.WithRegistry(r.registry))
	ready := make(chan *goja.Runtime, 1)
	done := make(chan error, 1)
	r.loop.Start()
	r.loop.RunOnLoop(func(vm *goja.Runtime) {
		r.vm = vm
		ready <- vm
		if err := r.initialize(); err != nil {
			done <- err
			return
		}
		if err := ctx.Err(); err != nil {
			done <- err
			return
		}
		finish := func(value goja.Value) {
			if value == nil {
				done <- nil
				return
			}
			if object, ok := value.(*goja.Object); ok {
				if code, exiting := r.exits[object]; exiting {
					if code == 0 {
						done <- nil
					} else {
						done <- &ExitError{Code: code}
					}
					return
				}
			}
			failure := &ScriptError{}
			if err := inRuntime(vm, func() {
				failure.Message = value.String()
				if object, ok := value.(*goja.Object); ok {
					if unknown := object.Get("outcomeUnknown"); unknown != nil {
						failure.unknown = unknown.StrictEquals(vm.ToValue(true))
					}
					if message := object.Get("message"); message != nil && !goja.IsUndefined(message) {
						failure.Message = jsString(message)
					}
					if stack := object.Get("stack"); stack != nil && !goja.IsUndefined(stack) {
						failure.Stack = jsString(stack)
					}
				}
			}); err != nil {
				done <- err
				return
			}
			done <- failure
		}
		var result goja.Value
		var runErr error
		if options.Module {
			load, _ := goja.AssertFunction(vm.Get("require"))
			result, runErr = load(goja.Undefined(), vm.ToValue(filename))
		} else {
			parameters := []string{"require", "module", "exports", "__filename", "__dirname", "console", "process", "prompt", "run", "tool", "magi", "playbook", "runPlaybook", "toolResult", "finish", "imageSource", "renderImage", "videoSource", "renderVideo"}
			function, compileErr := vm.RunScript(filename, "(async function("+strings.Join(parameters, ",")+"){\n"+string(source)+"\n})")
			runErr = compileErr
			if compileErr == nil {
				module, exports := vm.NewObject(), vm.NewObject()
				_ = module.Set("exports", exports)
				arguments := make([]goja.Value, len(parameters))
				for i, name := range parameters {
					switch name {
					case "module":
						arguments[i] = module
					case "exports":
						arguments[i] = exports
					case "__filename":
						arguments[i] = vm.ToValue(filename)
					case "__dirname":
						arguments[i] = vm.ToValue(options.Directory)
					case "console":
						arguments[i] = r.console
					case "playbook":
						arguments[i] = r.toValue(options.Playbook)
					default:
						if value, ok := r.helpers[name]; ok {
							arguments[i] = value
						} else {
							arguments[i] = vm.Get(name)
						}
					}
				}
				if invoke, ok := goja.AssertFunction(function); ok {
					result, runErr = invoke(goja.Undefined(), arguments...)
				} else {
					runErr = errors.New("playbook body did not evaluate to a function")
				}
			}
		}
		if runErr != nil {
			if exception, ok := runErr.(*goja.Exception); ok {
				finish(exception.Value())
			} else {
				done <- runErr
			}
			return
		}
		if options.Module {
			finish(nil)
		} else if result.ExportType() == reflect.TypeFor[*goja.Promise]() {
			_, runErr = r.then(result, vm.ToValue(func(goja.FunctionCall) goja.Value { finish(nil); return goja.Undefined() }), vm.ToValue(func(call goja.FunctionCall) goja.Value { finish(call.Argument(0)); return goja.Undefined() }))
			if runErr != nil {
				done <- runErr
			}
		} else {
			finish(nil)
		}
	})
	vm := <-ready
	select {
	case err = <-done:
	case <-parent.Done():
		err = parent.Err()
		vm.Interrupt(err)
	}
	if err != nil {
		cancel()
	}
	closing := make(chan struct{})
	r.loop.RunOnLoop(func(*goja.Runtime) { r.closing = true; close(closing) })
	<-closing
	r.calls.Wait()
	r.loop.Stop()
	r.loop.Terminate()
	return err
}

type execution struct {
	ctx       context.Context
	options   Options
	vm        *goja.Runtime
	loop      *eventloop.EventLoop
	registry  *require.Registry
	calls     sync.WaitGroup
	callIndex uint64
	env       *goja.Object
	exits     map[*goja.Object]int
	closing   bool
	console   *goja.Object
	helpers   map[string]goja.Value
	define    goja.Callable
	entries   goja.Callable
	then      goja.Callable
	parseJSON goja.Callable
	buffer    *buffer.Buffer
}

func (r *execution) initialize() error {
	vm := r.vm
	buffer.Enable(vm)
	r.buffer = buffer.GetApi(vm)
	if err := r.installValues(); err != nil {
		return err
	}
	r.env = vm.NewObject()
	for key, value := range r.options.Env {
		_ = r.env.Set(key, r.toValue(value))
	}
	process := vm.NewObject()
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	_ = process.Set("env", r.env)
	_ = process.Set("argv", append([]string{executable, r.options.Filename}, r.options.Args...))
	_ = process.Set("cwd", func() string { return r.options.CWD })
	_ = process.Set("platform", "linux")
	_ = process.Set("execPath", executable)
	_ = process.Set("exit", func(call goja.FunctionCall) goja.Value {
		code := int(call.Argument(0).ToInteger())
		value := errorValue(vm, &ExitError{Code: code})
		_ = value.Set("name", "OrchestratorExit")
		_ = value.Set("code", code)
		r.exits[value] = code
		panic(value)
	})
	for _, stream := range []string{"stdout", "stderr"} {
		_ = process.Set(stream, map[string]any{"write": func(call goja.FunctionCall) goja.Value {
			r.output(stream, jsString(call.Argument(0)))
			return vm.ToValue(true)
		}})
	}
	_ = vm.Set("process", process)
	console := vm.NewObject()
	for _, name := range []string{"log", "info", "warn", "error", "debug"} {
		_ = console.Set(name, func(call goja.FunctionCall) goja.Value {
			text := ""
			for i, arg := range call.Arguments {
				if i > 0 {
					text += " "
				}
				if _, ok := arg.(goja.String); ok {
					text += arg.String()
					continue
				}
				value, err := r.stringify(arg)
				if err != nil {
					text += arg.String()
				} else if value != "undefined" {
					text += value
				}
			}
			r.output("console", text+"\n")
			return goja.Undefined()
		})
	}
	r.console = console
	jsconsole.Enable(vm)
	r.installFetch()
	if !r.options.Module {
		r.helpers = map[string]goja.Value{}
		for _, method := range []string{"prompt", "run", "tool", "magi", "runPlaybook", "toolResult", "finish", "imageSource", "renderImage", "videoSource", "renderVideo"} {
			r.helpers[method] = vm.ToValue(func(call goja.FunctionCall) goja.Value { return r.callback(method, call.Arguments) })
		}
	}
	return nil
}

func (r *execution) output(stream, text string) {
	if r.options.Output != nil {
		r.options.Output(stream, text)
	}
}

func (r *execution) callback(method string, arguments []goja.Value) goja.Value {
	// Goja reuses the call's argument stack after this native function returns.
	// Retain the values, while keeping objects live for lazy preparation.
	arguments = append([]goja.Value(nil), arguments...)
	promise, resolve, reject := r.vm.NewPromise()
	if r.closing {
		_ = reject(errorValue(r.vm, errors.New("playbook invocation has finished")))
		return r.vm.ToValue(promise)
	}
	recoverable := false
	if exception := r.vm.Try(func() {
		if method == "toolResult" && len(arguments) > 2 && !goja.IsUndefined(arguments[2]) && !goja.IsNull(arguments[2]) {
			value := arguments[2].ToObject(r.vm).Get("durable")
			recoverable = value != nil && value.StrictEquals(r.vm.ToValue(true))
		}
	}); exception != nil {
		_ = reject(exception.Value())
		return r.vm.ToValue(promise)
	}
	id := "call:" + strconv.FormatUint(r.callIndex, 10)
	r.callIndex++
	request := Call{ID: id, Method: method, Recoverable: recoverable}
	var once sync.Once
	var data Arguments
	var preparationError error
	request.Prepare = func(ctx context.Context) (Arguments, error) {
		once.Do(func() { data, preparationError = r.prepareOnLoop(ctx, method, arguments) })
		return data, preparationError
	}
	r.calls.Add(1)
	go func() {
		defer r.calls.Done()
		var value any
		var err error
		if r.options.Callback == nil {
			err = fmt.Errorf("playbook callback %s is unavailable", method)
		} else {
			value, err = r.options.Callback(r.ctx, request)
		}
		r.loop.RunOnLoop(func(vm *goja.Runtime) {
			if failure := inRuntime(vm, func() {
				if err != nil {
					var exception *goja.Exception
					if errors.As(err, &exception) {
						_ = reject(exception.Value())
					} else {
						_ = reject(errorValue(vm, err))
					}
				} else {
					if method == "finish" {
						_ = resolve(goja.Undefined())
					} else {
						_ = resolve(r.toValue(value))
					}
				}
			}); failure != nil && r.ctx.Err() == nil {
				var exception *goja.Exception
				if errors.As(failure, &exception) {
					_ = reject(exception.Value())
				} else {
					_ = reject(errorValue(vm, failure))
				}
			}
		})
	}()
	return r.vm.ToValue(promise)
}
