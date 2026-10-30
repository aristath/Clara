package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"sync"

	workspacefiles "github.com/aristath/go-workspace-files"
)

func run(input io.Reader, output io.Writer, handle func([]byte) []byte) error {
	reader := bufio.NewReader(input)
	var pending sync.WaitGroup
	var replies sync.Mutex
	var readErr, writeErr error
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			readErr = err
			break
		}
		if len(data) == 0 && err == io.EOF {
			break
		}
		// Requests carry their own root and owner; there is no shared inventory.
		// Slow filesystem work must not hold up unrelated metadata queries.
		pending.Add(1)
		go func() {
			defer pending.Done()
			reply := append(handle(data), '\n')
			replies.Lock()
			defer replies.Unlock()
			if writeErr != nil {
				return
			}
			if _, writeErr = output.Write(reply); writeErr != nil {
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
	if err := run(os.Stdin, os.Stdout, workspacefiles.Handle); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
