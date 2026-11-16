// Disposable native store used only by bridge and browser regression fixtures.
// Clara's application uses the HTTP client; this command uses only temporary task stores.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	storage "github.com/aristath/go-storage"
	todos "github.com/aristath/todo-app/tasks"
)

func run(input io.Reader, output io.Writer) (err error) {
	engine := todos.NewEngine()
	reader := bufio.NewReader(input)
	var pending sync.WaitGroup
	var writing sync.Mutex
	var writeError error
	defer func() { pending.Wait(); err = errors.Join(err, writeError) }()
	for {
		line, readError := reader.ReadBytes('\n')
		if readError != nil && readError != io.EOF {
			return readError
		}
		if len(line) == 0 && readError == io.EOF {
			break
		}
		var frame struct {
			ID      int64           `json:"id"`
			Request json.RawMessage `json:"request"`
		}
		err := json.Unmarshal(line, &frame)
		if err == nil {
			err = disposable(frame.Request)
		}
		var reply <-chan []byte
		if err == nil {
			reply = engine.Dispatch(frame.Request)
		} else {
			result := make(chan []byte, 1)
			result <- todos.Reply(nil, err)
			reply = result
		}
		pending.Add(1)
		go func() {
			defer pending.Done()
			data, err := json.Marshal(struct {
				ID    int64           `json:"id"`
				Reply json.RawMessage `json:"reply"`
			}{frame.ID, <-reply})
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
func disposable(data []byte) error {
	var request struct {
		Domain    string `json:"domain"`
		Directory string `json:"directory"`
	}
	if err := json.Unmarshal(data, &request); err != nil {
		return err
	}
	if request.Domain != "todos" {
		return errors.New("Todo fixture domain is required")
	}
	if request.Directory == "" {
		return nil
	}
	base, err := storage.CanonicalWritePath(os.TempDir())
	if err != nil {
		return err
	}
	path, err := storage.CanonicalWritePath(request.Directory)
	if err != nil {
		return err
	}
	relative, err := filepath.Rel(base, path)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return errors.New("Todo fixture accepts only disposable temporary stores")
	}
	return nil
}
func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
