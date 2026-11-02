module github.com/aristath/go-playbook-runtime

go 1.27.0

require (
	github.com/aristath/go-storage v0.0.0
	github.com/kaptinlin/jsonrepair v0.4.10
	golang.org/x/text v0.43.0
)

require (
	github.com/go-json-experiment/json v0.0.0-20260601182631-00ed12fed2a6 // indirect
	golang.org/x/sys v0.45.0 // indirect
)

replace github.com/aristath/go-storage => ../storage
