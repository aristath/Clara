module github.com/aristath/Clara/apps/clara-ui

go 1.27.0

require github.com/aristath/Clara/packages/core v0.0.0

require (
	github.com/aristath/go-storage v0.0.0 // indirect
	golang.org/x/sys v0.45.0 // indirect
)

replace github.com/aristath/Clara/packages/core => ../../packages/core

replace github.com/aristath/go-storage => ../../packages/storage
