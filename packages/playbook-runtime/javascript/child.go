package javascript

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"

	process "github.com/aristath/go-process-runtime"
	"github.com/dop251/goja"
)

func (r *execution) childProcessModule(vm *goja.Runtime, module *goja.Object) {
	exports := module.Get("exports").ToObject(vm)
	_ = exports.Set("spawnSync", func(call goja.FunctionCall) goja.Value {
		file := call.Argument(0).String()
		var args []string
		if !goja.IsUndefined(call.Argument(1)) {
			jsError(vm, vm.ExportTo(call.Argument(1), &args))
		}
		options := call.Argument(2)
		cwd := r.options.CWD
		env := map[string]string{}
		for _, key := range r.env.Keys() {
			env[key] = r.env.Get(key).String()
		}
		limit := 0
		timeout := time.Duration(0)
		if !goja.IsUndefined(options) && !goja.IsNull(options) {
			object := options.ToObject(vm)
			if value := object.Get("cwd"); value != nil && !goja.IsUndefined(value) {
				cwd = r.path(value)
			}
			if value := object.Get("env"); value != nil && !goja.IsUndefined(value) && !goja.IsNull(value) {
				env = map[string]string{}
				for _, key := range value.ToObject(vm).Keys() {
					item := value.ToObject(vm).Get(key)
					if item != nil && !goja.IsUndefined(item) {
						env[key] = item.String()
					}
				}
			}
			if value := object.Get("maxBuffer"); value != nil && !goja.IsUndefined(value) {
				limit = int(value.ToInteger())
			}
			if value := object.Get("timeout"); value != nil && !goja.IsUndefined(value) {
				timeout = time.Duration(value.ToInteger()) * time.Millisecond
			}
		}
		if limit <= 0 {
			limit = process.DefaultMaxBuffer
		}
		ctx := r.ctx
		if timeout > 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, timeout)
			defer cancel()
		}
		var stdout, stderr []byte
		var status *int
		var signal *string
		var err error
		executable, execErr := os.Executable()
		jsError(vm, execErr)
		if file == executable && len(args) == 0 {
			err = errors.New("JavaScript child requires a script filename")
		} else if file == executable {
			// Scripts invoking process.execPath use the same native JS engine.
			// No Node subprocess, extra supervisor or script rewrite is needed.
			var out, diagnostics bytes.Buffer
			childCtx, cancelChild := context.WithCancel(ctx)
			defer cancelChild()
			overflow := false
			err = Run(childCtx, Options{Filename: args[0], Args: args[1:], CWD: cwd, Env: env, Module: true, Output: func(stream, text string) {
				target := &out
				if stream == "stderr" {
					target = &diagnostics
				}
				available := limit - target.Len()
				if len(text) > available {
					target.WriteString(text[:available])
					overflow = true
					cancelChild()
				} else {
					target.WriteString(text)
				}
			}, Spawn: r.options.Spawn})
			code := 0
			if overflow {
				err = &exec.Error{Name: file, Err: syscall.ENOBUFS}
				sig := "SIGTERM"
				signal = &sig
			} else if ctx.Err() != nil {
				err = ctx.Err()
				sig := "SIGTERM"
				signal = &sig
			} else if err != nil {
				var exit *ExitError
				if errors.As(err, &exit) {
					code = exit.Code
				} else {
					code = 1
					var script *ScriptError
					if errors.As(err, &script) && script.Stack != "" {
						diagnostics.WriteString(script.Stack + "\n")
					} else {
						diagnostics.WriteString(err.Error() + "\n")
					}
				}
				err = nil
			}
			if err == nil {
				status = &code
			}
			stdout, stderr = out.Bytes(), diagnostics.Bytes()
		} else {
			overrides := map[string]any{}
			for key, value := range env {
				overrides[key] = value
			}
			var output process.Output
			if r.options.Spawn == nil {
				err = errors.New("playbook process execution is unavailable")
			} else {
				output, err = r.options.Spawn(ctx, process.Command{File: file, Args: args, Cwd: cwd, Env: overrides, ReplaceEnv: true, MaxBuffer: limit})
			}
			stdout, stderr, status, signal = output.Stdout, output.Stderr, output.ExitCode, output.Signal
			if err == nil {
				if output.BufferExceeded {
					err = syscall.ENOBUFS
				} else {
					err = ctx.Err()
				}
			}
		}
		result := vm.NewObject()
		if status == nil {
			_ = result.Set("status", goja.Null())
		} else {
			_ = result.Set("status", *status)
		}
		if signal == nil {
			_ = result.Set("signal", goja.Null())
		} else {
			_ = result.Set("signal", *signal)
		}
		encoded := encoding(options)
		for key, data := range map[string][]byte{"stdout": stdout, "stderr": stderr} {
			_ = result.Set(key, r.bytesValue(data, encoded))
		}
		if err != nil {
			value := errorValue(vm, err)
			if errors.Is(err, context.DeadlineExceeded) {
				_ = value.Set("code", "ETIMEDOUT")
			}
			if errors.Is(err, syscall.ENOBUFS) {
				_ = value.Set("message", fmt.Sprintf("spawnSync output exceeded %d bytes", limit))
			}
			_ = result.Set("error", value)
		}
		return result
	})
}
