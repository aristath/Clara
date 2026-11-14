module github.com/aristath/go-agenda

go 1.27.0

require (
	github.com/aristath/go-automation-events v0.0.0 // indirect
	github.com/emersion/go-ical v0.0.0-20250609112844-439c63cef608 // indirect
	github.com/teambition/rrule-go v1.8.2 // indirect
	golang.org/x/sys v0.45.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)

replace github.com/aristath/go-calendar => ../calendar

replace github.com/aristath/go-todos => ../todos

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-automations => ../automations

require (
	github.com/aristath/go-automations v0.0.0
	github.com/aristath/go-calendar v0.0.0
	github.com/aristath/go-storage v0.0.0
	github.com/aristath/go-todos v0.0.0
	github.com/aristath/todo-app v0.0.0
)

replace github.com/aristath/go-automation-events => ../automation-events

replace github.com/aristath/todo-app => ../../../todo-app
