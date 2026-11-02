package main

import (
	"bufio"
	"fmt"
	response "github.com/aristath/go-llm-response"
	"io"
	"os"
)

func run(input io.Reader, output io.Writer) error {
	reader := bufio.NewReader(input)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		if len(line) > 0 {
			if _, failure := output.Write(append(response.Handle(line), '\n')); failure != nil {
				return failure
			}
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
