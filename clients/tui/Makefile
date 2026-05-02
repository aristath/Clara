BIN ?= assistant-tui

.PHONY: test build build-linux-arm64

test:
	go test ./...

build:
	go build -ldflags='-s -w' -o $(BIN) .

build-linux-arm64:
	GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -ldflags='-s -w' -o $(BIN)-linux-arm64 .
