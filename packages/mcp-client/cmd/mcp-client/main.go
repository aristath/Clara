package main

import (
	"bufio"
	"context"
	"fmt"
	client "github.com/aristath/go-mcp-client"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"
)

func run(ctx context.Context, input io.Reader, output io.Writer) (err error) {
	ctx, cancel := context.WithCancel(ctx)
	server := client.NewServer(ctx)
	reader := bufio.NewReader(input)
	var pending sync.WaitGroup
	var mu sync.Mutex
	var writeErr error
	defer func() {
		cancel()
		pending.Wait()
		server.Pool.Shutdown()
		if err == nil {
			err = writeErr
		}
	}()
	for {
		data, err := reader.ReadBytes('\n')
		if len(data) > 0 {
			job := server.Accept(data)
			pending.Add(1)
			go func() {
				defer pending.Done()
				result := append(job(), '\n')
				mu.Lock()
				defer mu.Unlock()
				if writeErr == nil {
					_, writeErr = output.Write(result)
				}
			}()
		}
		if err != nil {
			if err != io.EOF {
				return err
			}
			break
		}
	}
	return nil
}
func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go func() { <-ctx.Done(); _ = os.Stdin.Close() }()
	if err := run(ctx, os.Stdin, os.Stdout); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, "MCP owner stopped")
		os.Exit(1)
	}
}
