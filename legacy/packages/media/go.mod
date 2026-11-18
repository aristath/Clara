module github.com/aristath/go-media

go 1.27.0

require (
	github.com/aristath/go-process-runtime v0.0.0
	github.com/aristath/go-storage v0.0.0
	golang.org/x/text v0.43.0
)

require (
	github.com/creack/pty v1.1.24 // indirect
	golang.org/x/sys v0.45.0 // indirect
)

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-process-runtime => ../process-runtime
