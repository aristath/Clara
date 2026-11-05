package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"

	agenda "github.com/aristath/go-agenda"
)

func run(input io.Reader, output io.Writer) (err error) {
	reader := bufio.NewReader(input)
	engine := agenda.NewEngine(agenda.SiblingCalculator())
	var pending sync.WaitGroup
	var writing sync.Mutex
	var writeError error
	defer func() {
		engine.Automations.Shutdown()
		pending.Wait()
		err = errors.Join(err, writeError, engine.Automations.Close())
	}()
	for {
		line, readError := reader.ReadBytes('\n')
		if readError != nil && readError != io.EOF {
			return readError
		}
		if len(line) == 0 && readError == io.EOF {
			break
		}
		var request struct {
			ID      int64           `json:"id"`
			Request json.RawMessage `json:"request"`
		}
		parseError := json.Unmarshal(line, &request)
		var result <-chan []byte
		if parseError == nil {
			result = engine.Dispatch(request.Request)
		}
		pending.Add(1)
		go func() {
			defer pending.Done()
			var reply []byte
			if parseError != nil {
				reply = agenda.Reply(nil, parseError)
			} else {
				reply = <-result
			}
			data, err := json.Marshal(struct {
				ID    int64           `json:"id"`
				Reply json.RawMessage `json:"reply"`
			}{request.ID, reply})
			writing.Lock()
			defer writing.Unlock()
			if err == nil {
				_, err = output.Write(append(data, '\n'))
			}
			if writeError == nil {
				writeError = err
			}
		}()
		if readError == io.EOF {
			break
		}
	}
	return nil
}
func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
