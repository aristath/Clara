module github.com/aristath/go-workspace-files

go 1.27.0

replace github.com/aristath/go-media => ../media

replace github.com/aristath/go-storage => ../storage

require (
	github.com/aristath/go-media v0.0.0
	github.com/aristath/go-storage v0.0.0
	github.com/ebitengine/purego v0.11.3
	golang.org/x/text v0.43.0
)

require golang.org/x/sys v0.45.0 // indirect
