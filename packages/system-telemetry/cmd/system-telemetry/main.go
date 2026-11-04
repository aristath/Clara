package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"

	telemetry "github.com/aristath/go-system-telemetry"
)

func run(ctx context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		<-ctx.Done()
		if closer, ok := input.(io.Closer); ok {
			closer.Close()
		}
	}()
	server := telemetry.NewServer(ctx)
	var jobs sync.WaitGroup
	var mu sync.Mutex
	var writeErr error
	reader := bufio.NewReader(input)
	for {
		data, err := reader.ReadBytes('\n')
		if len(data) > 0 {
			jobs.Add(1)
			go func() {
				defer jobs.Done()
				reply := server.Request(data)
				mu.Lock()
				defer mu.Unlock()
				if writeErr == nil && ctx.Err() == nil {
					_, writeErr = output.Write(append(reply, '\n'))
					if writeErr != nil {
						cancel()
					}
				}
			}()
		}
		if err != nil {
			cancel()
			jobs.Wait()
			if err != io.EOF {
				return err
			}
			return writeErr
		}
	}
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	fd, err := syscall.Dup(int(os.Stdin.Fd()))
	if err == nil {
		err = syscall.SetNonblock(fd, true)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Telemetry input unavailable")
		os.Exit(1)
	}
	input := os.NewFile(uintptr(fd), "stdin")
	defer input.Close()
	if err := run(ctx, input, os.Stdout); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, "Telemetry owner stopped")
		os.Exit(1)
	}
	if ctx.Err() != nil {
		stop()
		signal.Reset(syscall.SIGTERM)
		if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
			os.Exit(1)
		}
		select {}
	}
}
