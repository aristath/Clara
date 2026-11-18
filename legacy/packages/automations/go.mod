module github.com/aristath/go-automations

go 1.27.0

require (
	github.com/emersion/go-ical v0.0.0-20250609112844-439c63cef608 // indirect
	github.com/teambition/rrule-go v1.8.2 // indirect
	golang.org/x/sys v0.45.0 // indirect
)

replace github.com/aristath/go-calendar => ../calendar

replace github.com/aristath/go-storage => ../storage

require (
	github.com/aristath/go-automation-events v0.0.0
	github.com/aristath/go-calendar v0.0.0
	github.com/aristath/go-storage v0.0.0
	golang.org/x/text v0.43.0
)

replace github.com/aristath/go-automation-events => ../automation-events
