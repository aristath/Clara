module github.com/aristath/go-playbook-runtime

go 1.27.0

require (
	github.com/aristath/go-storage v0.0.0
	golang.org/x/text v0.43.0
)

require golang.org/x/sys v0.45.0 // indirect

replace github.com/aristath/go-storage => ../storage
