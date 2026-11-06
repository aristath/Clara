module github.com/aristath/go-llm-response

go 1.27.0

require (
	github.com/aristath/go-chat-context v0.0.0
	github.com/aristath/go-conversations v0.0.0
	github.com/aristath/go-settings v0.0.0
	github.com/aristath/go-storage v0.0.0
	golang.org/x/text v0.43.0
)

require (
	cloud.google.com/go/compute/metadata v0.3.0 // indirect
	github.com/ebitengine/purego v0.11.3 // indirect
	golang.org/x/crypto v0.58.0 // indirect
	golang.org/x/oauth2 v0.37.0 // indirect
	golang.org/x/sys v0.49.0 // indirect
)

replace github.com/aristath/go-storage => ../storage

replace github.com/aristath/go-chat-context => ../chat-context

replace github.com/aristath/go-conversations => ../conversations

replace github.com/aristath/go-auth => ../auth

replace github.com/aristath/go-settings => ../settings
