package main

import (
	"bufio"
	"context"
	"fmt"
	lighting "github.com/aristath/go-lighting"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"
)

func run(parent context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	server := lighting.NewServer(ctx)
	reader := bufio.NewReader(input)
	var jobs sync.WaitGroup
	var outputMu sync.Mutex
	var writeErr, readErr error
	go func() {
		<-ctx.Done()
		if closer, ok := input.(io.Closer); ok {
			_ = closer.Close()
		}
	}()
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			readErr = err
			break
		}
		if len(data) > 0 {
			job := server.Accept(data)
			jobs.Add(1)
			go func() {
				defer jobs.Done()
				reply := append(job(), '\n')
				// Interrupted requests are recovered by the supervisor, rather than
				// mistaken for completed domain failures during process teardown.
				if parent.Err() != nil {
					return
				}
				outputMu.Lock()
				defer outputMu.Unlock()
				if writeErr == nil && parent.Err() == nil {
					_, writeErr = output.Write(reply)
					if writeErr != nil {
						cancel()
					}
				}
			}()
		}
		if err == io.EOF {
			break
		}
	}
	cancel()
	server.Shutdown()
	jobs.Wait()
	if writeErr != nil {
		return writeErr
	}
	if parent.Err() != nil {
		return nil
	}
	return readErr
}
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// Inherited stdin can use a blocking syscall which Close cannot interrupt.
	// Register a nonblocking duplicate with Go's poller for signal cancellation.
	fd, err := syscall.Dup(int(os.Stdin.Fd()))
	if err == nil {
		err = syscall.SetNonblock(fd, true)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	input := os.NewFile(uintptr(fd), "stdin")
	defer input.Close()
	if err := run(ctx, input, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if ctx.Err() != nil {
		// Preserve signal termination after cleanup so the shared supervisor
		// recognizes worker interruption instead of a broken executable.
		stop()
		signal.Reset(syscall.SIGTERM)
		if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
			os.Exit(1)
		}
		// Delivery is asynchronous: returning first would report a clean exit.
		select {}
	}
}
