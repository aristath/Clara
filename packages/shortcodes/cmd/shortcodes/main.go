package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"sync"

	shortcodes "github.com/aristath/go-shortcodes"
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
		// File operations and independent parser sessions share the supervised pipe.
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
	if err := run(os.Stdin, os.Stdout, shortcodes.Handle); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
