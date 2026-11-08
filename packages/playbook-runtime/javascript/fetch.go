package javascript

import (
	"bytes"
	"errors"
	"io"
	"net/http"

	"github.com/dop251/goja"
	"github.com/dop251/goja_nodejs/buffer"
)

var scriptHTTP = func() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &http.Client{Transport: transport}
}()

func (r *execution) installFetch() {
	vm := r.vm
	_ = vm.Set("fetch", func(call goja.FunctionCall) goja.Value {
		promise, resolve, reject := vm.NewPromise()
		if r.closing {
			_ = reject(errorValue(vm, errors.New("playbook invocation has finished")))
			return vm.ToValue(promise)
		}
		method := "GET"
		var body []byte
		headers := http.Header{}
		if value := call.Argument(1); !goja.IsUndefined(value) && !goja.IsNull(value) {
			options := value.ToObject(vm)
			if value := options.Get("method"); value != nil && !goja.IsUndefined(value) {
				method = value.String()
			}
			if value := options.Get("body"); value != nil && !goja.IsUndefined(value) && !goja.IsNull(value) {
				body = buffer.Bytes(vm, value)
			}
			if value := options.Get("headers"); value != nil && !goja.IsUndefined(value) && !goja.IsNull(value) {
				for _, key := range value.ToObject(vm).Keys() {
					headers.Set(key, value.ToObject(vm).Get(key).String())
				}
			}
		}
		request, err := http.NewRequestWithContext(r.ctx, method, call.Argument(0).String(), bytes.NewReader(body))
		if err != nil {
			_ = reject(vm.NewGoError(err))
			return vm.ToValue(promise)
		}
		request.Header = headers
		r.calls.Add(1)
		go func() {
			defer r.calls.Done()
			response, err := scriptHTTP.Do(request)
			var data []byte
			if err == nil {
				data, err = io.ReadAll(response.Body)
				_ = response.Body.Close()
			}
			r.loop.RunOnLoop(func(vm *goja.Runtime) {
				if failure := inRuntime(vm, func() {
					if err != nil {
						_ = reject(vm.NewGoError(err))
						return
					}
					result := vm.NewObject()
					_ = result.Set("status", response.StatusCode)
					_ = result.Set("statusText", http.StatusText(response.StatusCode))
					_ = result.Set("ok", response.StatusCode >= 200 && response.StatusCode < 300)
					_ = result.Set("url", response.Request.URL.String())
					_ = result.Set("headers", map[string]any{"get": func(name string) any {
						value := response.Header.Get(name)
						if value == "" {
							return nil
						}
						return value
					}, "has": func(name string) bool { _, ok := response.Header[http.CanonicalHeaderKey(name)]; return ok }})
					used := false
					for _, method := range []string{"text", "json", "arrayBuffer"} {
						_ = result.Set(method, func(goja.FunctionCall) goja.Value {
							p, resolve, reject := vm.NewPromise()
							if used {
								_ = reject(vm.NewTypeError("Body has already been read"))
								return vm.ToValue(p)
							}
							used = true
							_ = result.Set("bodyUsed", true)
							if method == "arrayBuffer" {
								_ = resolve(vm.NewArrayBuffer(data))
							} else {
								value := r.bytesValue(data, "utf8")
								var err error
								if method == "json" {
									value, err = r.parseJSON(goja.Undefined(), value)
								}
								if err != nil {
									_ = reject(vm.NewGoError(err))
								} else {
									_ = resolve(value)
								}
							}
							return vm.ToValue(p)
						})
					}
					_ = result.Set("bodyUsed", false)
					_ = resolve(result)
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
		return vm.ToValue(promise)
	})
}
