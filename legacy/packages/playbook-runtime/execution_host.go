package playbooks

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// ExecutionHost supplies capabilities and publication to the existing cursor.
// A returned event is acknowledged only after Emit has saved it successfully.
type ExecutionHost struct {
	Execute func(call, step *Object, control *ExecutionControl, emit func(*Object) error) (string, error)
	Emit    func(*Object) error
	// Acknowledge retires receipts after canonical completion publication. The
	// owner retains failed acknowledgements for recovery; they do not fail a run.
	Acknowledge func(control string)
	// Checkpointed closes the accepted-call publication boundary, including late
	// results after a composite timeout. Receipt retirement must wait for it.
	Checkpointed func(call *Object, err error)
	SyntaxError  func(raw string) (string, error)
	// Resume/Observe carry this native cursor through the existing host receipt.
	// They do not serialize a JavaScript heap or create another durable store.
	Resume  *Object
	Observe func(*Object) error
}

type executionMessage struct {
	event   *Object
	input   *Object
	ack     chan error
	settled bool
	failure error
	budget  *Object
	control string
	acked   string
}

type hostedExecutionControl struct {
	control *ExecutionControl
	step    *Object
	parent  context.Context
	settled chan struct{}
	retired bool
}

func (h hostedExecutionControl) clear() {
	if h.retired {
		return
	}
	h.control.Clear()
	if h.settled != nil {
		close(h.settled)
	}
}

var errExecutionClosed = errors.New("Playbook execution closed")
var errExecutionStopped = errors.New("Playbook execution frame stopped")

// RunExecution drives the native cursor without a second store or scheduler.
// The caller retains accepted capability outcomes; Emit is its canonical event
// publication boundary, not an individual browser connection.
func RunExecution(lifetime, parent context.Context, input *Object, host ExecutionHost) (err error) {
	// The recovery lifetime belongs to the execution owner, not an HTTP caller or
	// the cancelled run. Accepted outputs still have to reach their checkpoints.
	transition := func(calculate func() (*Object, error)) (*Object, error) {
		warned := false
		for {
			value, failure := calculate()
			if failure == nil || !isStorage(failure) {
				return value, failure
			}
			if !warned {
				log.Printf("Playbook checkpoint needs recovery: %v", failure)
				warned = true
			}
			timer := time.NewTimer(retryDelay)
			select {
			case <-timer.C:
			case <-lifetime.Done():
				timer.Stop()
				return nil, errors.Join(failure, context.Cause(lifetime))
			}
		}
	}
	input = cloneObject(input)
	if input == nil {
		input = j.New()
	}
	progress := cloneObject(host.Resume)
	if progress == nil {
		progress = j.New()
	}
	state := object(progress.Get("state"))
	if text(input.Get("executionId")) == "" {
		if id := text(object(state.Get("scope")).Get("executionId")); id != "" {
			input.Set("executionId", id)
		} else {
			input.Set("executionId", uuid())
		}
	}
	if state == nil {
		state, err = transition(func() (*Object, error) { return startExecution(cloneObject(input)) })
		if err != nil {
			return err
		}
	} else if object(state.Get("scope")).Get("executionId") != input.Get("executionId") {
		return errors.New("Execution continuation belongs to its original invocation")
	}
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	controls := map[string]hostedExecutionControl{}
	messages := make(chan executionMessage)
	closed := make(chan struct{})
	var workers sync.WaitGroup
	var mu sync.Mutex
	stopped := map[any]bool{}
	for _, id := range array(progress.Get("stopped")) {
		stopped[id] = true
	}
	calls, controlRecords := progress.Ensure("calls"), progress.Ensure("controls")
	observe := func() error {
		if host.Observe == nil {
			return nil
		}
		progress.Set("state", state)
		ids := []any{}
		mu.Lock()
		for id := range stopped {
			ids = append(ids, id)
		}
		mu.Unlock()
		progress.Set("stopped", ids)
		return host.Observe(object(compatibleValue(cloneObject(progress), nil, nil)))
	}
	collectControls := func() {
		needed := map[string]bool{}
		var keep func(string)
		keep = func(id string) {
			if id == "" || needed[id] {
				return
			}
			needed[id] = true
			keep(text(object(controlRecords.Get(id)).Get("parent")))
		}
		for id, hosted := range controls {
			if !hosted.retired || (host.Acknowledge != nil && object(controlRecords.Get(id)).Get("acknowledged") != true) {
				keep(id)
			}
		}
		for _, value := range calls.Values() {
			keep(text(object(value).Get("control")))
		}
		for _, id := range controlRecords.Keys() {
			if !needed[id] {
				controlRecords.Del(id)
				delete(controls, id)
			}
		}
	}
	drained := []executionMessage{}
	var drainFailures []error
	finished := false
	send := func(message executionMessage) bool {
		select {
		case messages <- message:
			return true
		case <-closed:
			return false
		}
	}
	acknowledging := map[string]bool{}
	acknowledge := func(id string) {
		if host.Acknowledge != nil && !acknowledging[id] {
			acknowledging[id] = true
			workers.Go(func() {
				host.Acknowledge(id)
				send(executionMessage{acked: id})
			})
		}
	}
	var processing *executionMessage
	drain := func() {
		close(closed)
		for _, hosted := range controls {
			hosted.clear()
		}
		clear(controls)
		workers.Wait()
		err = errors.Join(append([]error{err}, drainFailures...)...)
		// Cancellation still settles accepted call outputs into the existing
		// checkpoint before their owner can release the corresponding receipt.
		if processing != nil {
			drained = append(drained, *processing)
			processing = nil
		}
		for _, message := range drained {
			reply, failure := transition(func() (*Object, error) {
				return nextExecution(cloneObject(state), message.input.Copy().Merge(j.New("aborted", true)), message.settled)
			})
			if failure != nil {
				err = errors.Join(err, failure)
				continue
			}
			state = object(reply.Get("state"))
		}
		drained = nil
		progress.Set("calls", j.New())
		progress.Set("controls", j.New())
	}
	defer func() {
		if !finished {
			cancel(errExecutionClosed)
		}
		select {
		case <-closed:
		default:
			drain()
		}
	}()
	launch := func(original *Object) error {
		call := cloneObject(original)
		hosted, ok := controls[text(call.Get("control"))]
		if !ok {
			return errors.New("Playbook integration has no active step control")
		}
		// Keep this call's checkpoint scope even if a composite timeout retires
		// its cursor frame before an uninterruptible effect returns its output.
		checkpointScope := j.New("scope", cloneObject(object(state.Get("scope"))))
		// The original frame may already have retired after a composite timeout.
		// Checkpoint identity only needs its step, path and iteration, all retained
		// with the call/control rather than a second copy of its execution tree.
		frame := j.New("steps", []any{hosted.step}, "index", 0, "path", call.Get("path"), "iteration", call.Get("iteration"))
		workers.Go(func() {
			call.Set("dispatched", false)
			value, failure := host.Execute(call, hosted.step, hosted.control, func(event *Object) error {
				event = cloneObject(event)
				if path := text(call.Get("path")); path != "" && event.Get("type") != "done" {
					event.Set("loopPath", path)
				}
				ack := make(chan error)
				if !send(executionMessage{event: event, ack: ack}) {
					return errExecutionClosed
				}
				select {
				case err := <-ack:
					if err != nil {
						return err
					}
				case <-closed:
					return errExecutionClosed
				}
				mu.Lock()
				defer mu.Unlock()
				for _, id := range array(call.Get("parents")) {
					if stopped[id] {
						return errExecutionStopped
					}
				}
				return nil
			})
			call.Set("failed", failure != nil)
			input := j.New("id", call.Get("id"), "value", value)
			if failure != nil {
				input.Set("notDispatched", call.Get("dispatched") == false)
				if errors.Is(failure, errExecutionStopped) {
					input.Set("stopped", true)
				} else {
					input.Set("error", failure.Error())
					input.Set("cancelled", hosted.parent.Err() != nil)
				}
			}
			_, checkpointFailure := transition(func() (*Object, error) {
				return nil, finishExecutionCall(checkpointScope, frame, input)
			})
			if host.Checkpointed != nil {
				host.Checkpointed(call, checkpointFailure)
			}
			if !send(executionMessage{input: input, settled: true, failure: checkpointFailure}) {
				mu.Lock()
				drained = append(drained, executionMessage{input: input, settled: true})
				if checkpointFailure != nil {
					drainFailures = append(drainFailures, checkpointFailure)
				}
				mu.Unlock()
			}
		})
		return nil
	}
	var pending *executionMessage
	installControl := func(id string, record *Object, parent context.Context) hostedExecutionControl {
		step := object(record.Get("step"))
		control := NewExecutionControl(parent, number(j.Number(step.Get("timeout"))))
		if saved := object(record.Get("budget")); saved != nil {
			control.restore(saved)
		} else if includes(text(step.Get("type")), "loop", "condition", "until") {
			control.Start()
		}
		hosted := hostedExecutionControl{control: control, step: step, parent: parent, retired: record.Get("retired") == true}
		if hosted.retired {
			control.Clear()
		} else {
			control.observe = func(budget *Object) error {
				ack := make(chan error)
				if !send(executionMessage{control: id, budget: budget, ack: ack}) {
					return errExecutionClosed
				}
				select {
				case failure := <-ack:
					return failure
				case <-closed:
					return errExecutionClosed
				}
			}
		}
		if control.timeout != nil && includes(text(step.Get("type")), "loop", "condition", "until") && !hosted.retired {
			hosted.settled = make(chan struct{})
			workers.Go(func() {
				select {
				case <-control.Context.Done():
					if context.Cause(control.Context) == control.timeout {
						send(executionMessage{input: j.New("controlError", id, "error", control.timeout.Error())})
					}
				case <-hosted.settled:
				case <-closed:
				}
			})
		}
		record.Set("budget", control.snapshot())
		return hosted
	}
	var restoreControl func(string) error
	restoring := map[string]bool{}
	restoreControl = func(id string) error {
		if _, ok := controls[id]; ok {
			return nil
		}
		if restoring[id] {
			return errors.New("Execution control continuation contains a cycle")
		}
		restoring[id] = true
		record := object(controlRecords.Get(id))
		if record == nil {
			return errors.New("Execution control continuation is unavailable")
		}
		parent := ctx
		if inherited := text(record.Get("parent")); inherited != "" {
			if err := restoreControl(inherited); err != nil {
				return err
			}
			parent = controls[inherited].control.Context
		}
		controls[id] = installControl(id, record, parent)
		return nil
	}
	for _, id := range controlRecords.Keys() {
		if err := restoreControl(id); err != nil {
			return err
		}
	}
	if progress.Get("finished") == true {
		finished = true
		return nil
	}
	if err := observe(); err != nil {
		return err
	}
	for id, hosted := range controls {
		if hosted.retired && object(controlRecords.Get(id)).Get("acknowledged") != true {
			acknowledge(id)
		}
	}
	for _, value := range calls.Values() {
		if err := launch(object(value)); err != nil {
			return err
		}
	}
	publish := func(event *Object, terminal bool) error {
		emission := object(progress.Get("emission"))
		if emission == nil {
			sequence := number(progress.Get("sequence")) + 1
			progress.Set("sequence", sequence)
			emission = j.New("event", event, "terminal", terminal)
			progress.Set("emission", emission)
		}
		if err := observe(); err != nil {
			return err
		}
		if err := host.Emit(object(emission.Get("event"))); err != nil {
			return err
		}
		progress.Del("emission")
		progress.Del("command")
		if terminal {
			progress.Set("finished", true)
		}
		return observe()
	}
	if emission := object(progress.Get("emission")); emission != nil {
		terminal := emission.Get("terminal") == true
		if err := publish(object(emission.Get("event")), terminal); err != nil {
			return err
		}
		if terminal {
			finished = true
			return nil
		}
	}
	for {
		command := object(progress.Get("command"))
		if command == nil {
			var input *Object
			checkpointed := false
			if pending == nil {
				select {
				case message := <-messages:
					pending = &message
				default:
				}
			}
			if pending != nil {
				message := *pending
				pending = nil
				if message.failure != nil {
					return message.failure
				}
				if message.acked != "" {
					object(controlRecords.Get(message.acked)).Set("acknowledged", true)
					delete(acknowledging, message.acked)
					collectControls()
					if failure := observe(); failure != nil {
						return failure
					}
					continue
				}
				if message.budget != nil {
					object(controlRecords.Get(message.control)).Set("budget", message.budget)
					failure := observe()
					select {
					case message.ack <- failure:
					case <-closed:
					}
					if failure != nil {
						return failure
					}
					continue
				}
				if message.event != nil {
					failure := publish(object(compatibleValue(message.event, nil, nil)), false)
					select {
					case message.ack <- failure:
					case <-ctx.Done():
					}
					if failure != nil {
						return failure
					}
					continue
				}
				input = message.input
				checkpointed = message.settled
			}
			if input == nil {
				input = j.New()
			}
			input.Set("aborted", ctx.Err() != nil)
			processing = &executionMessage{input: input, settled: checkpointed}
			reply, failure := transition(func() (*Object, error) { return nextExecution(cloneObject(state), cloneObject(input), checkpointed) })
			if failure != nil {
				return failure
			}
			state = object(reply.Get("state"))
			processing = nil
			if input.Has("id") {
				calls.Del(j.String(input.Get("id")))
			}
			command = object(reply.Get("command"))
			progress.Set("command", command)
			collectControls()
			if err := observe(); err != nil {
				return err
			}
		}
		switch command.Get("kind") {
		case "event":
			mu.Lock()
			for _, id := range array(command.Get("stopFrames")) {
				stopped[id] = true
			}
			mu.Unlock()
			if command.Has("syntax") && host.SyntaxError != nil {
				message, failure := host.SyntaxError(text(command.Get("syntax")))
				if failure != nil {
					return failure
				}
				if message != "" {
					object(command.Get("event")).Set("error", message)
				}
			}
			if failure := publish(object(compatibleValue(command.Get("event"), nil, nil)), false); failure != nil {
				return failure
			}
		case "enter":
			parent := ctx
			if inherited, ok := controls[text(command.Get("parent"))]; ok {
				parent = inherited.control.Context
			}
			id := text(command.Get("id"))
			record := j.New("step", command.Get("step"), "parent", command.Get("parent"))
			controlRecords.Set(id, record)
			controls[id] = installControl(id, record, parent)
		case "leave":
			id := text(command.Get("id"))
			if hosted, ok := controls[id]; ok {
				hosted.clear()
				hosted.retired = true
				controls[id] = hosted
				object(controlRecords.Get(id)).Merge(j.New("retired", true, "budget", hosted.control.snapshot()))
				acknowledge(id)
			}
		case "call":
			if ctx.Err() == nil {
				frame := executionFrame(state, array(command.Get("parents"))[0])
				if frame.Has("iteration") {
					command.Set("iteration", frame.Get("iteration"))
				}
				calls.Set(j.String(command.Get("id")), cloneObject(command))
				progress.Del("command")
				if err := observe(); err != nil {
					return err
				}
				if failure := launch(command); failure != nil {
					return failure
				}
			} else {
				pending = &executionMessage{input: j.New("id", command.Get("id"), "notDispatched", true)}
			}
		case "wait":
			select {
			case message := <-messages:
				pending = &message
			case <-ctx.Done():
			}
		case "done":
			kind := "done"
			if command.Get("cancelled") == true {
				kind = "cancelled"
			}
			drain()
			if err != nil {
				return err
			}
			finished = true
			return publish(j.New("type", kind), true)
		}
		progress.Del("command")
		collectControls()
		if failure := observe(); failure != nil {
			return failure
		}
	}
}
