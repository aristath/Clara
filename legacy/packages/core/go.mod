module github.com/aristath/Clara/packages/core

go 1.27.0

require (
	cloud.google.com/go/compute/metadata v0.3.0 // indirect
	github.com/aristath/go-automation-events v0.0.0 // indirect
	github.com/aristath/go-automations v0.0.0 // indirect
	github.com/aristath/go-todos v0.0.0 // indirect
	github.com/coder/websocket v1.8.15 // indirect
	github.com/creack/pty v1.1.24 // indirect
	github.com/dlclark/regexp2/v2 v2.11.0 // indirect
	github.com/dop251/base64dec v0.0.0-20231022112746-c6c9f9a96217 // indirect
	github.com/dop251/goja_nodejs v0.0.0-20260918173711-b481721df8a2 // indirect
	github.com/ebitengine/purego v0.11.3 // indirect
	github.com/emersion/go-ical v0.0.0-20250609112844-439c63cef608 // indirect
	github.com/evanw/esbuild v0.28.2 // indirect
	github.com/go-json-experiment/json v0.0.0-20260601182631-00ed12fed2a6 // indirect
	github.com/go-sourcemap/sourcemap v2.1.4+incompatible // indirect
	github.com/google/jsonschema-go v0.4.3 // indirect
	github.com/google/pprof v0.0.0-20240727154555-813a5fbdbec8 // indirect
	github.com/kaptinlin/jsonrepair v0.4.10 // indirect
	github.com/phpdave11/gofpdi v1.0.14-0.20211212211723-1f10f9844311 // indirect
	github.com/pkg/errors v0.8.1 // indirect
	github.com/segmentio/asm v1.1.3 // indirect
	github.com/segmentio/encoding v0.5.4 // indirect
	github.com/teambition/rrule-go v1.8.2 // indirect
	github.com/yosida95/uritemplate/v3 v3.0.2 // indirect
	golang.org/x/crypto v0.58.0 // indirect
	golang.org/x/net v0.60.0 // indirect
	golang.org/x/oauth2 v0.37.0 // indirect
	golang.org/x/sync v0.24.0 // indirect
	golang.org/x/time v0.15.0 // indirect
)

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-auth => ../auth

replace github.com/aristath/go-settings => ../settings

replace github.com/aristath/go-identity => ../identity

replace github.com/aristath/go-instructions => ../instructions

replace github.com/aristath/go-workspace-files => ../workspace-files

replace github.com/aristath/go-media => ../media

replace github.com/aristath/go-system-telemetry => ../system-telemetry

replace github.com/aristath/go-llm-response => ../llm-response

require (
	github.com/aristath/Clara/apps/clara-ui v0.0.0
	github.com/aristath/go-agenda v0.0.0
	github.com/aristath/go-audio-transcription v0.0.0
	github.com/aristath/go-auth v0.0.0
	github.com/aristath/go-calendar v0.0.0
	github.com/aristath/go-chat-context v0.0.0
	github.com/aristath/go-conversations v0.0.0
	github.com/aristath/go-epicure v0.0.0
	github.com/aristath/go-identity v0.0.0
	github.com/aristath/go-instructions v0.0.0
	github.com/aristath/go-lighting v0.0.0
	github.com/aristath/go-llm-response v0.0.0
	github.com/aristath/go-mcp-client v0.0.0
	github.com/aristath/go-media v0.0.0
	github.com/aristath/go-playbook-runtime v0.0.0
	github.com/aristath/go-process-runtime v0.0.0
	github.com/aristath/go-settings v0.0.0
	github.com/aristath/go-sounds v0.0.0
	github.com/aristath/go-storage v0.0.0
	github.com/aristath/go-system-telemetry v0.0.0
	github.com/aristath/go-workspace-files v0.0.0
	github.com/aristath/todo-app v0.0.0
	github.com/dop251/goja v0.0.0-20261107161106-d6eaa50db8bc
	github.com/gorilla/websocket v1.5.3
	github.com/modelcontextprotocol/go-sdk v1.8.0
	github.com/signintech/gopdf v0.38.4
	github.com/yuin/goldmark v1.8.7
	golang.org/x/sys v0.49.0
	golang.org/x/text v0.43.0
)

replace github.com/aristath/go-agenda => ../agenda

replace github.com/aristath/go-epicure => ../epicure

replace github.com/aristath/go-calendar => ../calendar

replace github.com/aristath/go-todos => ../todos

replace github.com/aristath/go-automations => ../automations

replace github.com/aristath/go-automation-events => ../automation-events

replace github.com/aristath/Clara/apps/clara-ui => ../../apps/clara-ui

replace github.com/aristath/go-conversations => ../conversations

replace github.com/aristath/go-chat-context => ../chat-context

replace github.com/aristath/go-process-runtime => ../process-runtime

replace github.com/aristath/go-playbook-runtime => ../playbook-runtime

replace github.com/aristath/go-mcp-client => ../mcp-client

replace github.com/aristath/go-lighting => ../lighting

replace github.com/aristath/go-audio-transcription => ../audio-transcription

replace github.com/aristath/go-sounds => ../sounds

replace github.com/aristath/todo-app => ../../../todo-app
