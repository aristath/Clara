package main

import (
	"bufio"
	"fmt"
	"io"
	"os"

	playbooks "github.com/aristath/go-playbook-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func run(input io.Reader, output io.Writer) error {
	engine := playbooks.NewEngine()
	defer engine.Close()
	reader := bufio.NewReader(input)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil && err != io.EOF {
			return err
		}
		if len(line) == 0 && err == io.EOF {
			return nil
		}
		value, parseErr := j.Decode(line)
		request, _ := value.(*j.Object)
		var response *j.Object
		if parseErr != nil {
			response = j.New("id", nil, "reply", j.New("error", parseErr.Error()))
		} else {
			response = j.New("id", request.Get("id"), "reply", j.New("value", engine.Execute(object(request.Get("request")))))
		}
		if _, writeErr := output.Write(append(j.Encode(response), '\n')); writeErr != nil {
			return writeErr
		}
		if err == io.EOF {
			return nil
		}
	}
}
func object(value any) *j.Object { o, _ := value.(*j.Object); return o }
func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
