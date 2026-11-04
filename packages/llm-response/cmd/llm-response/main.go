package main

import (
	"bufio"
	"context"
	"fmt"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
	"io"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
)

func run(input io.Reader, output io.Writer) error {
	return runOwner(context.Background(), input, output)
}
func runOwner(parent context.Context, input io.Reader, output io.Writer) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	reader := bufio.NewReader(input)
	var pending sync.WaitGroup
	var writing sync.Mutex
	var writeErr error
	active := map[string]context.CancelFunc{}
	var requests sync.Mutex
	write := func(line []byte) {
		writing.Lock()
		defer writing.Unlock()
		if writeErr == nil {
			_, writeErr = output.Write(append(line, '\n'))
			if writeErr != nil {
				cancel()
				if closer, ok := input.(io.Closer); ok {
					_ = closer.Close()
				}
			}
		}
	}
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			value, _ := j.Decode(line)
			envelope, _ := value.(*j.Object)
			q, _ := envelope.Get("request").(*j.Object)
			op, _ := q.Get("op").(string)
			requestID, _ := q.Get("requestId").(string)
			if op == "metadata-cancel" {
				requests.Lock()
				if stop := active[requestID]; stop != nil {
					stop()
				}
				requests.Unlock()
				write(response.Handle(line))
			} else if strings.HasPrefix(op, "metadata-") {
				requestCtx, stop := context.WithCancel(ctx)
				requests.Lock()
				active[requestID] = stop
				requests.Unlock()
				pending.Add(1)
				go func(data []byte, id string) {
					defer pending.Done()
					defer stop()
					write(response.HandleContext(requestCtx, data))
					requests.Lock()
					delete(active, id)
					requests.Unlock()
				}(line, requestID)
			} else {
				write(response.HandleContext(ctx, line))
			}
		}
		if err != nil {
			cancel()
			pending.Wait()
			if writeErr != nil {
				return writeErr
			}
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func main() {
	var err error
	if len(os.Args) > 1 && os.Args[1] == "--request" {
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
		defer stop()
		err = response.ServeRequest(ctx, os.Stdin, os.Stdout)
		if ctx.Err() != nil {
			return
		}
	} else {
		// The calculation owner retains ordinary process termination. EOF cancels
		// admitted metadata; a signal closes its sockets without replaying a request.
		err = run(os.Stdin, os.Stdout)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
