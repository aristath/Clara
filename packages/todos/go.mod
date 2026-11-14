module github.com/aristath/go-todos

go 1.27.0

replace github.com/aristath/todo-app => ../../../todo-app

require (
	github.com/aristath/go-storage v0.0.0
	github.com/aristath/todo-app v0.0.0
)

require (
	github.com/teambition/rrule-go v1.8.2 // indirect
	golang.org/x/sys v0.45.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)

replace github.com/aristath/go-storage => ../storage
