package main

import (
	"bufio"
	"context"
	"fmt"
	sounds "github.com/aristath/go-sounds"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"
)

func run(ctx context.Context, input io.Reader, output io.Writer) error {
	server := sounds.NewServer(ctx)
	reader := bufio.NewReader(input)
	var pending sync.WaitGroup
	var replies sync.Mutex
	var writeErr, readErr error
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			readErr = err
			break
		}
		if len(data) == 0 && err == io.EOF {
			break
		}
		job := server.Accept(data)
		pending.Add(1)
		go func() {
			defer pending.Done()
			reply := append(job(), '\n')
			replies.Lock()
			defer replies.Unlock()
			if writeErr != nil {
				return
			}
			_, writeErr = output.Write(reply)
			if writeErr != nil {
				if closer, ok := input.(io.Closer); ok {
					_ = closer.Close()
				}
			}
		}()
		if err == io.EOF {
			break
		}
	}
	pending.Wait()
	if writeErr != nil {
		return writeErr
	}
	return readErr
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() { <-ctx.Done(); _ = os.Stdin.Close() }()
	if err := run(ctx, os.Stdin, os.Stdout); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
