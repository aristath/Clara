module github.com/aristath/go-playbook-runtime

go 1.27.0

require (
	github.com/aristath/go-process-runtime v0.0.0
	github.com/aristath/go-storage v0.0.0
	github.com/dop251/goja v0.0.0-20261107161106-d6eaa50db8bc
	github.com/dop251/goja_nodejs v0.0.0-20260918173711-b481721df8a2
	github.com/evanw/esbuild v0.28.2
	github.com/kaptinlin/jsonrepair v0.4.10
	golang.org/x/text v0.43.0
)

require (
	github.com/creack/pty v1.1.24 // indirect
	github.com/dlclark/regexp2/v2 v2.11.0 // indirect
	github.com/dop251/base64dec v0.0.0-20231022112746-c6c9f9a96217 // indirect
	github.com/go-json-experiment/json v0.0.0-20260601182631-00ed12fed2a6 // indirect
	github.com/go-sourcemap/sourcemap v2.1.4+incompatible // indirect
	github.com/google/pprof v0.0.0-20240727154555-813a5fbdbec8 // indirect
	golang.org/x/net v0.27.0 // indirect
	golang.org/x/sys v0.45.0 // indirect
)

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-process-runtime => ../process-runtime
