package main

import (
	"bufio"
	"fmt"
	"io"
	"os"

	conversations "github.com/aristath/go-conversations"
)

func run(input io.Reader, output io.Writer) error {
	reader := bufio.NewReader(input)
	for {
		data, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		if len(data) == 0 && err == io.EOF {
			return nil
		}
		if _, err := output.Write(append(conversations.Request(data), '\n')); err != nil {
			return err
		}
		if err == io.EOF {
			return nil
		}
	}
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
