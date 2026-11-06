module github.com/aristath/Clara/packages/core

go 1.27.0

require (
	github.com/aristath/go-media v0.0.0 // indirect
	github.com/ebitengine/purego v0.11.3 // indirect
	golang.org/x/sys v0.45.0 // indirect
)

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-auth => ../auth

replace github.com/aristath/go-settings => ../settings

replace github.com/aristath/go-identity => ../identity

replace github.com/aristath/go-instructions => ../instructions

replace github.com/aristath/go-workspace-files => ../workspace-files

replace github.com/aristath/go-media => ../media

replace github.com/aristath/go-llm-response => ../llm-response

require (
	github.com/aristath/Clara/apps/clara-ui v0.0.0
	github.com/aristath/go-auth v0.0.0
	github.com/aristath/go-identity v0.0.0
	github.com/aristath/go-instructions v0.0.0
	github.com/aristath/go-llm-response v0.0.0
	github.com/aristath/go-settings v0.0.0
	github.com/aristath/go-storage v0.0.0
	github.com/aristath/go-workspace-files v0.0.0
	golang.org/x/text v0.43.0
)

replace github.com/aristath/Clara/apps/clara-ui => ../../apps/clara-ui
