package javascript

import (
	"bufio"
	"context"
	"errors"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// WorkerFrame keeps JS values opaque to the physical transport. The native
// callback owner and this VM share ordered JSON and special-number metadata.
func WorkerFrame(value *j.Object) string {
	safe, numbers := j.EncodeSpecialNumbers(value)
	return string(j.Encode(safe.(*j.Object).Merge(j.New("numbers", numbers))))
}

func ReadWorkerFrame(text string) (*j.Object, error) {
	value, err := j.Decode([]byte(text))
	if err != nil {
		return nil, err
	}
	object, ok := value.(*j.Object)
	if !ok || object == nil {
		return nil, errors.New("JavaScript worker frame is unavailable")
	}
	if numbers, ok := object.Get("numbers").([]any); ok {
		if _, err := j.DecodeSpecialNumbers(object, numbers); err != nil {
			return nil, err
		}
		object.Del("numbers")
	}
	return object, nil
}

// WorkerFailure carries only the failure properties exposed by this JS engine.
func WorkerFailure(err error) *j.Object {
	if err == nil {
		return nil
	}
	value := j.New("message", err.Error())
	var unknown interface{ OutcomeUnknown() bool }
	if errors.As(err, &unknown) && unknown.OutcomeUnknown() {
		value.Set("outcomeUnknown", true)
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		value.Set("errno", -int(errno))
	}
	var path *os.PathError
	if errors.As(err, &path) {
		value.Merge(j.New("path", path.Path, "syscall", path.Op))
	}
	return value
}

type workerCallbackFailure struct {
	message string
	cause   error
	unknown bool
}

func (e *workerCallbackFailure) Error() string        { return e.message }
func (e *workerCallbackFailure) Unwrap() error        { return e.cause }
func (e *workerCallbackFailure) OutcomeUnknown() bool { return e.unknown }

func workerError(value *j.Object) error {
	if value == nil {
		return nil
	}
	message, _ := value.Get("message").(string)
	var err error = errors.New(message)
	if number, ok := value.Get("errno").(float64); ok && number < 0 {
		err = syscall.Errno(-int(number))
		if path, ok := value.Get("path").(string); ok {
			op, _ := value.Get("syscall").(string)
			err = &os.PathError{Op: op, Path: path, Err: err}
		}
	}
	return &workerCallbackFailure{message: message, cause: err, unknown: value.Get("outcomeUnknown") == true}
}

// The process holds one live VM, not application stores or callback policy.
// A lost Core observer can reattach without evaluating the script a second time.
func playbookWorker(input io.Reader, output io.Writer) error {
	reader := bufio.NewReader(input)
	read := func() (*j.Object, error) {
		line, err := reader.ReadString('\n')
		if err != nil {
			return nil, err
		}
		frame, err := ReadWorkerFrame(line)
		if err == nil {
			if data, ok := frame.Get("data").(string); ok {
				return ReadWorkerFrame(data)
			}
		}
		return frame, err
	}
	var writes sync.Mutex
	emit := func(kind, data string) error {
		writes.Lock()
		defer writes.Unlock()
		_, err := io.WriteString(output, string(j.Encode(j.New("type", kind, "data", data)))+"\n")
		return err
	}
	request, err := read()
	if err != nil {
		return err
	}
	pid := os.Getpid()
	_, birth, _ := strings.Cut(storage.WriterIdentity(pid), ":")
	if _, err := io.WriteString(output, string(j.Encode(j.New("type", "started", "pid", pid, "birth", birth)))+"\n"); err != nil {
		return err
	}
	admission, err := read()
	if err == nil && admission.Get("type") == "cancel" {
		return emit("result", WorkerFrame(j.New("output", "", "failure", WorkerFailure(context.Canceled))))
	}
	if err != nil || admission.Get("type") != "admit" {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	transport, disconnect := context.WithCancel(context.Background())
	defer disconnect()
	type callback struct {
		call Call
		done chan *j.Object
	}
	var mu sync.Mutex
	pending := map[string]*callback{}
	last := ""
	go func() {
		defer disconnect()
		defer cancel()
		for {
			command, err := read()
			if err != nil {
				return
			}
			if command.Get("type") == "cancel" {
				cancel()
				continue
			}
			id, _ := command.Get("id").(string)
			mu.Lock()
			call := pending[id]
			mu.Unlock()
			if call == nil {
				continue
			}
			switch command.Get("type") {
			case "prepare":
				go func() {
					args, err := call.call.Prepare(ctx)
					// The original exception stays in Call.Prepare. Formatting it here
					// could execute its JS toString outside the event loop.
					var failure *j.Object
					if err != nil {
						failure = j.New("message", "JavaScript helper arguments could not be prepared")
					}
					frame := j.New("id", id, "failure", failure)
					// Convert the struct before applying ordered/special-number encoding.
					arguments := j.New("args", args.Args, "env", j.New(), "missing", args.Missing, "context", []any{})
					for key, value := range args.Env {
						arguments.Get("env").(*j.Object).Set(key, value)
					}
					missing := make([]any, len(args.Missing))
					for i, path := range args.Missing {
						missing[i] = path
					}
					arguments.Set("missing", missing)
					entries := []any{}
					for _, entry := range args.Context {
						var value any
						if entry.Value != nil {
							value = *entry.Value
						}
						entries = append(entries, j.New("key", entry.Key, "value", value))
					}
					arguments.Set("context", entries)
					frame.Set("arguments", arguments)
					_ = emit("prepared", WorkerFrame(frame))
				}()
			case "return":
				mu.Lock()
				delete(pending, id)
				if text, ok := command.Get("output").(string); ok {
					last = text
				}
				mu.Unlock()
				call.done <- command
			}
		}
	}()
	env := map[string]string{}
	if values, ok := request.Get("env").(*j.Object); ok {
		for _, key := range values.Keys() {
			env[key], _ = values.Get(key).(string)
		}
	}
	text := func(key string) string { value, _ := request.Get(key).(string); return value }
	dispatch := func(ctx context.Context, call Call) (any, error) {
		entry := &callback{call: call, done: make(chan *j.Object, 1)}
		mu.Lock()
		pending[call.ID] = entry
		mu.Unlock()
		if err := emit("call", WorkerFrame(j.New("id", call.ID, "method", call.Method, "recoverable", call.Recoverable))); err != nil {
			return nil, err
		}
		stop := context.AfterFunc(ctx, func() { _ = emit("callback-cancelled", WorkerFrame(j.New("id", call.ID))) })
		defer stop()
		select {
		case reply := <-entry.done:
			if reply.Get("preparationFailed") == true {
				_, original := call.Prepare(ctx)
				return nil, original
			}
			failure, _ := reply.Get("failure").(*j.Object)
			return reply.Get("value"), workerError(failure)
		case <-transport.Done():
			return nil, transport.Err()
		}
	}
	sequence := 0
	err = Run(ctx, Options{Filename: text("filename"), Directory: text("directory"), CWD: text("cwd"), Env: env, Playbook: request.Get("playbook"),
		Callback: dispatch,
		Output:   func(stream, text string) { _ = emit("output", WorkerFrame(j.New("stream", stream, "text", text))) },
		Spawn: func(ctx context.Context, command process.Command) (process.Output, error) {
			sequence++
			args := make([]any, len(command.Args))
			for i, value := range command.Args {
				args[i] = value
			}
			env := j.New()
			for key, value := range command.Env {
				env.Set(key, value)
			}
			value, err := dispatch(ctx, Call{ID: "spawn:" + strconv.Itoa(sequence), Method: "spawn",
				Prepare: func(context.Context) (Arguments, error) {
					return Arguments{Args: []any{j.New("file", command.File, "args", args, "cwd", command.Cwd, "env", env,
						"replaceEnv", command.ReplaceEnv, "ownDescendantSessions", command.OwnDescendantSessions, "timeoutMs", float64(command.Timeout)/float64(time.Millisecond), "maxBuffer", command.MaxBuffer)}}, nil
				}})
			var output process.Output
			if err == nil {
				err = j.Unmarshal(j.Encode(value), &output)
			}
			return output, err
		}})
	mu.Lock()
	result := j.New("output", last, "failure", WorkerFailure(err))
	mu.Unlock()
	return emit("result", WorkerFrame(result))
}
