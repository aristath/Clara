package domains

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"testing"

	javascript "github.com/aristath/go-playbook-runtime/javascript"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Like the model-request fixture, this supplies only the physical host. It runs
// the actual utility executable and frames; Core still owns every callback,
// permission, checkpoint and canonical result under test.
func nativeTestJavascriptWorkers(t *testing.T) func(context.Context, *j.Object) (*j.Object, bool, error) {
	t.Helper()
	type worker struct {
		stdin    io.WriteCloser
		cancel   context.CancelFunc
		reply    *j.Object
		calls    map[string]string
		prepared map[string]chan string
		events   []any
	}
	var mu sync.Mutex
	var pending sync.WaitGroup
	workers := map[string]*worker{}
	t.Cleanup(func() {
		mu.Lock()
		for _, worker := range workers {
			worker.stdin.Close()
			worker.cancel()
		}
		mu.Unlock()
		pending.Wait()
	})
	return func(ctx context.Context, request *j.Object) (*j.Object, bool, error) {
		id := stringValue(request.Get("id"))
		if !strings.HasSuffix(id, ":playbook-javascript") {
			return nil, false, nil
		}
		mu.Lock()
		call := workers[id]
		write := func(value *j.Object) error {
			_, err := fmt.Fprintln(call.stdin, javascript.WorkerFrame(value))
			return err
		}
		if request.Get("command") == "start" && call == nil {
			effect := objectValue(objectValue(request.Get("input")).Get("effect"))
			if effect.Get("kind") != "playbook-javascript" {
				mu.Unlock()
				return nil, true, fmt.Errorf("unexpected JavaScript effect: %s", j.Encode(effect))
			}
			lifetime, cancel := context.WithCancel(context.Background())
			command := exec.CommandContext(lifetime, stringValue(effect.Get("executable")), "--javascript-playbook")
			stdin, err := command.StdinPipe()
			if err != nil {
				cancel()
				mu.Unlock()
				return nil, true, err
			}
			stdout, err := command.StdoutPipe()
			if err != nil {
				cancel()
				mu.Unlock()
				return nil, true, err
			}
			if err := command.Start(); err != nil {
				cancel()
				mu.Unlock()
				return nil, true, err
			}
			call = &worker{stdin: stdin, cancel: cancel, reply: j.New("status", "running"), calls: map[string]string{}, prepared: map[string]chan string{}}
			workers[id] = call
			if err := write(objectValue(effect.Get("request"))); err != nil {
				cancel()
				mu.Unlock()
				return nil, true, err
			}
			pending.Add(1)
			go func(call *worker) {
				defer pending.Done()
				defer cancel()
				reader := bufio.NewReader(stdout)
				for {
					line, err := reader.ReadString('\n')
					if err != nil {
						break
					}
					value, err := j.Decode([]byte(line))
					if err != nil {
						t.Error(err)
						break
					}
					event := objectValue(value)
					mu.Lock()
					switch event.Get("type") {
					case "started":
						_, err = fmt.Fprintln(stdin, `{"type":"admit"}`)
					case "call":
						frame, failure := javascript.ReadWorkerFrame(stringValue(event.Get("data")))
						if failure != nil {
							err = failure
							break
						}
						call.calls[stringValue(frame.Get("id"))] = stringValue(event.Get("data"))
					case "callback-cancelled":
						frame, failure := javascript.ReadWorkerFrame(stringValue(event.Get("data")))
						if failure != nil {
							err = failure
							break
						}
						key := stringValue(frame.Get("id"))
						if raw := call.calls[key]; raw != "" {
							metadata, failure := javascript.ReadWorkerFrame(raw)
							if failure != nil {
								err = failure
								break
							}
							metadata.Set("cancelled", true)
							call.calls[key] = javascript.WorkerFrame(metadata)
						}
					case "prepared":
						frame, failure := javascript.ReadWorkerFrame(stringValue(event.Get("data")))
						if failure != nil {
							err = failure
							break
						}
						call.prepared[stringValue(frame.Get("id"))] <- stringValue(event.Get("data"))
					case "output":
						call.events = append(call.events, event)
					case "result":
						call.reply = j.New("status", "done", "receipt", id, "value", event.Get("data"))
					}
					mu.Unlock()
					if err != nil {
						t.Error(err)
						break
					}
				}
				err := command.Wait()
				mu.Lock()
				if call.reply.Get("status") != "done" {
					call.reply = j.New("status", "done", "receipt", id, "failure", j.New("message", fmt.Sprint("JavaScript fixture disconnected: ", err), "outcomeUnknown", true))
				}
				mu.Unlock()
			}(call)
		}
		if call == nil {
			mu.Unlock()
			return j.New("host", request.Get("host"), "status", "missing"), true, nil
		}
		switch request.Get("command") {
		case "ack":
			if request.Get("receipt") == call.reply.Get("receipt") {
				call.stdin.Close()
				delete(workers, id)
				mu.Unlock()
				return j.New("host", request.Get("host"), "status", "missing"), true, nil
			}
		case "cancel":
			if err := write(j.New("type", "cancel")); err != nil {
				mu.Unlock()
				return nil, true, err
			}
		case "control":
			control := objectValue(request.Get("control"))
			key := stringValue(control.Get("id"))
			if control.Get("type") == "prepare" {
				prepared := make(chan string, 1)
				call.prepared[key] = prepared
				if err := write(control); err != nil {
					mu.Unlock()
					return nil, true, err
				}
				mu.Unlock()
				select {
				case value := <-prepared:
					return j.New("host", request.Get("host"), "status", "running", "controlValue", value), true, nil
				case <-ctx.Done():
					return nil, true, ctx.Err()
				}
			}
			if control.Get("type") == "return" {
				if err := write(control); err != nil {
					mu.Unlock()
					return nil, true, err
				}
				delete(call.calls, key)
			}
		}
		reply := call.reply.Copy().Merge(j.New("host", request.Get("host")))
		calls := []any{}
		for _, data := range call.calls {
			calls = append(calls, data)
		}
		reply.Set("pending", calls)
		if after, ok := request.Get("after").(float64); ok {
			start := min(int(after), len(call.events))
			end := min(start+128, len(call.events))
			reply.Set("progress", j.New("events", append([]any{}, call.events[start:end]...), "after", end, "more", end < len(call.events)))
		}
		mu.Unlock()
		return reply, true, nil
	}
}
