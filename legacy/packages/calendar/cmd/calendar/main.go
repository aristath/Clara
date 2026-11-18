package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	calendar "github.com/aristath/go-calendar"
)

func run(ctx context.Context, path string, input io.Reader, output io.Writer) error {
	config, err := calendar.LoadConfig(path)
	if err != nil {
		return err
	}
	data, err := io.ReadAll(io.LimitReader(input, config.MaxRequestBytes+1))
	if err != nil {
		return err
	}
	if int64(len(data)) > config.MaxRequestBytes {
		return fmt.Errorf("calendar request exceeds configured byte safeguard")
	}
	reply, err := calendar.ResponseBytes(ctx, data, config)
	if err != nil {
		return err
	}
	if int64(len(reply)) > config.MaxResponseBytes {
		return fmt.Errorf("calendar response exceeds configured byte safeguard; request a smaller page")
	}
	_, err = output.Write(append(reply, '\n'))
	return err
}
func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: calendar CONFIG_FILE")
		os.Exit(1)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1], os.Stdin, os.Stdout); err != nil {
		data, _ := json.Marshal(map[string]string{"error": err.Error()})
		fmt.Fprintln(os.Stderr, string(data))
		os.Exit(1)
	}
}
