package domains

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"syscall"
	"time"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Physical commands keep the same provider receipt as other admitted effects.
// The native process owner executes argv and returns bytes without a shell or
// text conversion. JavaScript evaluation never runs in that provider process.
func (a *playbookActions) spawn(ctx context.Context, parent *j.Object, sequence int, command process.Command) (process.Output, error) {
	a.mu.Lock()
	parentID := stringValue(parent.Get("callId"))
	a.mu.Unlock()
	id := fmt.Sprintf("%s:spawn:%d", parentID, sequence)
	frame, err := a.lookupFrame(id, j.New("domain", "playbook-action", "user", a.p.user, "callId", id))
	if err != nil {
		return process.Output{}, err
	}
	if err := a.retainChild(parent, id); err != nil {
		return process.Output{}, err
	}
	args := make([]any, len(command.Args))
	for i, value := range command.Args {
		args[i] = value
	}
	value, err := a.physical(ctx, frame, j.New("kind", "playbook-process", "request", j.New("file", command.File, "args", args,
		"cwd", command.Cwd, "env", wireObject(command.Env), "replaceEnv", command.ReplaceEnv, "timeoutMs", float64(command.Timeout)/float64(time.Millisecond),
		"maxBuffer", command.MaxBuffer, "ownDescendantSessions", command.OwnDescendantSessions, "binary", true)))
	if err != nil {
		var uncertain interface{ OutcomeUnknown() bool }
		if errors.As(err, &uncertain) && uncertain.OutcomeUnknown() {
			a.mu.Lock()
			parent.Set("outcomeUnknown", true)
			failure := a.p.x.retainInvocationFrame(a.p.x.host.ObservationContext(), a.p.user, parent)
			a.mu.Unlock()
			if failure != nil {
				return process.Output{}, failure
			}
		}
		return process.Output{}, err
	}
	var result process.Result
	if err := decode(objectValue(value), &result); err != nil {
		return process.Output{}, err
	}
	output := process.Output{Stdout: result.StdoutBytes, Stderr: result.StderrBytes, ExitCode: result.ExitCode, TimedOut: result.TimedOut,
		Cancelled: result.Cancelled, Signal: result.Signal, BufferExceeded: result.BufferExceeded}
	if result.ExitCode != nil && *result.ExitCode < 0 {
		output.ExitCode = nil
		return output, &exec.Error{Name: command.File, Err: syscall.Errno(-*result.ExitCode)}
	}
	if command.Stdout != nil {
		_, err = command.Stdout.Write(output.Stdout)
		output.Stdout = nil
	}
	return output, err
}

// A parent's accepted output also acknowledges failed helpers that its script
// handled successfully. Retain their existing receipt identities before dispatch.
func (a *playbookActions) retainChild(parent *j.Object, id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	children := values(parent.Get("processes"))
	for _, child := range children {
		if child == id {
			return nil
		}
	}
	parent.Set("processes", append(children, id))
	return a.p.x.retainInvocationFrame(a.p.x.host.ObservationContext(), a.p.user, parent)
}
