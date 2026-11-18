package main

import (
	"context"
	"encoding/json"
	"fmt"
	transcription "github.com/aristath/go-audio-transcription"
	"io"
	"os"
	"os/signal"
	"syscall"
)

func run(ctx context.Context, configPath string, input io.Reader, output io.Writer) error {
	config, err := transcription.LoadConfig(configPath)
	if err != nil {
		return err
	}
	var request struct {
		Path    string                `json:"path"`
		Options transcription.Options `json:"options"`
	}
	decoder := json.NewDecoder(io.LimitReader(input, config.Limits.MaxRequestBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		return fmt.Errorf("decode request: %w", err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("expected one JSON request")
	}
	result, err := transcription.Transcribe(ctx, config, request.Path, request.Options)
	if err != nil {
		return err
	}
	return json.NewEncoder(output).Encode(result)
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: audio-transcribe CONFIG.json")
		os.Exit(1)
	}
	if err := run(ctx, os.Args[1], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
