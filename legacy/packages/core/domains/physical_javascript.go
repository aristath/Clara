package domains

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	javascript "github.com/aristath/go-playbook-runtime/javascript"
	j "github.com/aristath/go-storage/jsonvalue"
)

type physicalLog []byte

func (b *physicalLog) Write(data []byte) (int, error) {
	*b = append(*b, data...)
	if len(*b) > 1024*1024 {
		*b = (*b)[len(*b)-1024*1024:]
	}
	return len(data), nil
}

type physicalJSCallback struct {
	raw, prepared string
	preparing     bool
	ready         chan struct{}
	err           error
}

// The existing worker keeps its VM and lazy arguments in the retained physical
// lifetime. Only Core's observer reconnects; neither the script nor its ordinary
// filesystem effects are evaluated again.
func physicalJavascript(ctx context.Context, effect *j.Object, call *physicalCall) *j.Object {
	var writes, mu sync.Mutex
	var stdin io.WriteCloser
	var stderr physicalLog
	disconnected := false
	pending := j.New()
	unknown := func(message string) error {
		return &conversations.JobOutcomeUnknown{Err: errors.New(message)}
	}
	send := func(value *j.Object) error {
		writes.Lock()
		defer writes.Unlock()
		if stdin == nil {
			return unknown("JavaScript process disconnected")
		}
		_, err := fmt.Fprintln(stdin, javascript.WorkerFrame(value))
		if err != nil {
			return unknown("JavaScript process disconnected: " + err.Error())
		}
		return nil
	}
	command := exec.CommandContext(ctx, stringValue(effect.Get("executable")), "--javascript-playbook")
	command.Cancel = func() error { return send(j.New("type", "cancel")) }
	command.WaitDelay = 2 * time.Second
	command.Stderr = &stderr
	failure := func(err error, admitted bool) *j.Object {
		return j.New("failure", j.New("message", err.Error(), "storage", false, "outcomeUnknown", admitted))
	}
	var err error
	stdin, err = command.StdinPipe()
	if err != nil {
		return failure(err, false)
	}
	defer stdin.Close()
	stdout, err := command.StdoutPipe()
	if err != nil {
		return failure(err, false)
	}
	if err = command.Start(); err != nil {
		return failure(err, false)
	}
	defer func() {
		mu.Lock()
		defer mu.Unlock()
		disconnected = true
		for _, entry := range pending.Values() {
			callback := entry.(*physicalJSCallback)
			if callback.ready != nil && callback.prepared == "" && callback.err == nil {
				callback.err = unknown("JavaScript callback preparation disconnected")
				close(callback.ready)
			}
		}
	}()
	call.setControl(func(control *j.Object) (any, error) {
		mu.Lock()
		defer mu.Unlock()
		if control.Get("type") == "observe" {
			frames := []any{}
			for _, entry := range pending.Values() {
				frames = append(frames, entry.(*physicalJSCallback).raw)
			}
			return frames, nil
		}
		id := stringValue(control.Get("id"))
		callback, _ := pending.Get(id).(*physicalJSCallback)
		if callback == nil {
			return nil, nil
		}
		if control.Get("type") == "prepare" {
			if !callback.preparing {
				if disconnected {
					return nil, unknown("JavaScript process disconnected")
				}
				callback.preparing = true
				callback.ready = make(chan struct{})
				if err := send(control); err != nil {
					callback.err = err
					close(callback.ready)
				}
			}
			mu.Unlock()
			<-callback.ready
			mu.Lock()
			return callback.prepared, callback.err
		}
		if control.Get("type") == "return" {
			if disconnected {
				return nil, unknown("JavaScript process disconnected")
			}
			if err := send(control); err != nil {
				return nil, err
			}
			pending.Del(id)
			return nil, nil
		}
		return nil, errors.New("Unknown JavaScript callback control")
	})
	if err = send(objectValue(effect.Get("request"))); err != nil {
		_ = command.Process.Kill()
		_ = command.Wait()
		return failure(err, false)
	}
	admitted := false
	var result any
	complete := false
	reader := bufio.NewReader(stdout)
	for {
		line, readErr := reader.ReadString('\n')
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				err = readErr
			}
			break
		}
		value, decodeErr := j.Decode([]byte(line))
		if decodeErr != nil {
			err = decodeErr
			break
		}
		event := objectValue(value)
		kind := event.Get("type")
		if kind == "started" {
			control := "admit"
			if ctx.Err() != nil {
				control = "cancel"
			}
			err = send(j.New("type", control))
			admitted = control == "admit" && err == nil
		} else if kind == "output" {
			call.publish(event)
		} else if kind == "result" {
			result, complete = event.Get("data"), true
		} else if kind == "call" || kind == "prepared" || kind == "callback-cancelled" {
			frame, frameErr := javascript.ReadWorkerFrame(stringValue(event.Get("data")))
			if frameErr != nil {
				err = frameErr
				break
			}
			mu.Lock()
			id := stringValue(frame.Get("id"))
			callback, _ := pending.Get(id).(*physicalJSCallback)
			switch kind {
			case "call":
				pending.Set(id, &physicalJSCallback{raw: stringValue(event.Get("data"))})
			case "prepared":
				if callback != nil && callback.ready != nil && callback.prepared == "" && callback.err == nil {
					callback.prepared = stringValue(event.Get("data"))
					close(callback.ready)
				}
			case "callback-cancelled":
				if callback != nil {
					metadata, failure := javascript.ReadWorkerFrame(callback.raw)
					if failure == nil {
						metadata.Set("cancelled", true)
						callback.raw = javascript.WorkerFrame(metadata)
					} else {
						err = failure
					}
				}
			}
			mu.Unlock()
		} else {
			err = errors.New("Unknown JavaScript worker frame")
		}
		if err != nil {
			break
		}
	}
	if err != nil {
		_ = command.Process.Kill()
	}
	waitErr := command.Wait()
	if complete {
		return j.New("value", result)
	}
	if err == nil {
		err = waitErr
	}
	message := "JavaScript process ended without its result"
	if len(stderr) > 0 {
		message = string(stderr)
	} else if err != nil {
		message += ": " + err.Error()
	}
	return failure(errors.New(message), admitted)
}
