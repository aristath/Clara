module github.com/aristath/go-chat-context

go 1.27.0

require (
	github.com/aristath/go-conversations v0.0.0
	github.com/aristath/go-storage v0.0.0
)

require (
	github.com/aristath/go-settings v0.0.0 // indirect
	golang.org/x/crypto v0.58.0 // indirect
	golang.org/x/sys v0.49.0 // indirect
	golang.org/x/text v0.43.0 // indirect
)

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-conversations => ../conversations

replace github.com/aristath/go-settings => ../settings
