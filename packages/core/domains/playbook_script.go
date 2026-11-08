package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	playbooks "github.com/aristath/go-playbook-runtime"
	javascript "github.com/aristath/go-playbook-runtime/javascript"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

type playbookScript struct {
	a                 *playbookActions
	frame, call, step *j.Object
	control           *playbooks.ExecutionControl
	emit              func(*j.Object) error
	dir, checkpoint   string
	id, semantic      string
	mu                sync.Mutex
	state             *j.Object
	last              string
}

func (s *playbookScript) save(patch func(*j.Object)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	patch(s.state)
	if s.checkpoint == "" {
		return nil
	}
	ctx := s.a.p.x.host.ObservationContext()
	for {
		_, err := playbookValue(s.a.p.x.handler.definitions.Execute(j.New("domain", "run-state", "op", "write", "path", s.checkpoint, "text", string(j.Pretty(s.state))+"\n")))
		if err == nil {
			return nil
		}
		if executionPause(ctx, 250*time.Millisecond, nil) != nil {
			return conversations.ErrJobDetached
		}
	}
}

func (a *playbookActions) script(call, step *j.Object, control *playbooks.ExecutionControl, frame *j.Object, emit func(*j.Object) error) (string, error) {
	h := a.p.x.handler
	if conversations.IsInnerProfile(stringValue(a.scope.Get("profile"))) {
		book, err := h.toolPlaybook(j.New(), stringValue(a.target.Get("id")))
		if err != nil {
			return "", err
		}
		if book == nil {
			return "", errors.New("Inner playbook definition is missing")
		}
		if _, err := a.exposure(control.Context).policy("authorize-playbook", j.New("playbook", book)); err != nil {
			return "", err
		}
	}
	dir := stringValue(a.target.Get("playbookDir"))
	if dir == "" {
		dir = a.cwd
	}
	s := &playbookScript{a: a, frame: frame, call: call, step: step, control: control, emit: emit, dir: dir, state: j.New(), id: stringValue(frame.Get("callId")), semantic: stringValue(frame.Get("semantic"))}
	if runID := a.runID; runID != "" {
		work := filepath.Join(a.cwd, ".work")
		_, _ = playbookValue(h.definitions.Execute(j.New("domain", "run-state", "op", "prune-checkpoints", "path", work, "runId", runID, "now", float64(time.Now().UnixMilli()))))
		name, err := h.playbookInterpret("checkpoint-name", runID, step.Get("id"), call.Get("path"))
		if err != nil {
			return "", err
		}
		s.checkpoint = filepath.Join(work, stringValue(name))
		key := stringValue(step.Get("id"))
		if path := stringValue(call.Get("path")); path != "" {
			key = path + "/" + key
		}
		required := false
		for _, value := range values(objectValue(a.request.Get("resume")).Get("interrupted")) {
			required = required || value == key
		}
		state, err := playbookValue(h.definitions.Execute(j.New("domain", "run-state", "op", "read", "path", s.checkpoint, "required", required)))
		if err != nil {
			return "", conversations.JobStorageUnavailable(err.Error())
		}
		s.state = objectValue(state)
		if err := s.save(func(*j.Object) {}); err != nil {
			return "", err
		}
	}
	release, err := a.admit(control, call, step, emit)
	if err != nil {
		return "", err
	}
	defer release()
	call.Set("dispatched", true)
	control.Start()
	env := map[string]string{}
	for _, entry := range os.Environ() {
		key, value, _ := strings.Cut(entry, "=")
		env[key] = value
	}
	outputs := objectValue(objectValue(call.Get("input")).Get("outputs"))
	for _, key := range outputs.Keys() {
		env[key] = stringValue(outputs.Get(key))
	}
	file := stringValue(objectValue(step.Get("config")).Get("file"))
	if !filepath.IsAbs(file) {
		file = filepath.Join(dir, file)
	}
	ctx, cancel := context.WithCancelCause(control.Context)
	defer cancel(nil)
	sequence := 0
	err = javascript.Run(ctx, javascript.Options{Filename: file, Directory: dir, CWD: h.appRoot, Env: env,
		Playbook: j.New("id", a.target.Get("id"), "dir", dir, "cwd", a.cwd, "runId", a.runID), Callback: s.callback,
		Spawn: func(ctx context.Context, command process.Command) (process.Output, error) {
			sequence++
			return a.spawn(ctx, frame, sequence, command)
		},
		Output: func(stream, text string) {
			if stream != "console" {
				log.Print(text)
				return
			}
			if failure := emit(j.New("type", "node:token", "id", step.Get("id"), "text", text)); failure != nil {
				cancel(failure)
			}
		}})
	s.mu.Lock()
	last := s.last
	s.mu.Unlock()
	return last, err
}

func scriptKind(method string) string {
	switch method {
	case "finish":
		return "result"
	case "runPlaybook":
		return "playbook"
	case "toolResult":
		return "tool-result"
	case "imageSource":
		return "image-source"
	case "videoSource":
		return "video-source"
	case "renderImage":
		return "image-render"
	case "renderVideo":
		return "video-render"
	}
	return method
}

func (s *playbookScript) callback(ctx context.Context, call javascript.Call) (any, error) {
	kind := scriptKind(call.Method)
	s.mu.Lock()
	cached, pending, publications := s.state.Get(call.ID), s.state.Get(call.ID+":run"), s.state.Get(call.ID+":publications")
	s.mu.Unlock()
	id := s.id + "/" + call.ID
	frame, err := s.a.lookupFrame(id, j.New("domain", "playbook-action", "user", s.a.p.user, "callId", id, "semantic", s.semantic+"/"+call.ID))
	if err != nil {
		return nil, err
	}
	if err := s.a.retainChild(s.frame, id); err != nil {
		return nil, err
	}
	// A surviving raw receipt can reconcile a replaced Core. Without that
	// observation, the original checkpoint policy preserves an uncertain intent.
	preflightPending := pending
	if frame.Has("prepared") {
		preflightPending = nil
	}
	plan, err := s.a.p.x.handler.playbookInterpret("helper-checkpoint", kind, call.ID, cached, preflightPending, call.Recoverable)
	if err != nil {
		return nil, err
	}
	finish := func(output string) (any, error) {
		if publications != nil {
			rows, err := j.Decode([]byte(stringValue(publications)))
			if err != nil {
				return nil, err
			}
			for _, value := range values(rows) {
				publication := objectValue(value)
				if err := s.a.exposure(s.a.p.x.host.ObservationContext()).acknowledge(stringValue(publication.Get("name")), stringValue(publication.Get("callId")), objectValue(publication.Get("owner"))); err != nil {
					return nil, err
				}
			}
		}
		if s.checkpoint != "" {
			for {
				err := s.a.releaseFrame(s.a.p.x.host.ObservationContext(), frame)
				if err == nil {
					break
				}
				if executionPause(s.a.p.x.host.ObservationContext(), 250*time.Millisecond, nil) != nil {
					return nil, conversations.ErrJobDetached
				}
			}
			if err := s.save(func(state *j.Object) { state.Del(call.ID + ":publications"); state.Del(call.ID + ":run") }); err != nil {
				return nil, err
			}
		}
		s.mu.Lock()
		s.last = output
		s.mu.Unlock()
		if call.Method == "finish" {
			return nil, nil
		}
		if call.Method == "toolResult" || strings.HasSuffix(call.Method, "Source") || strings.HasPrefix(call.Method, "render") {
			return j.Decode([]byte(output))
		}
		return output, nil
	}
	if output, ok := objectValue(plan).Get("cached").(string); ok {
		return finish(output)
	}
	if objectValue(plan).Get("intent") == true {
		if err := s.save(func(state *j.Object) { state.Set(call.ID+":run", "started") }); err != nil {
			return nil, err
		}
	}
	prepared := objectValue(frame.Get("prepared"))
	if prepared == nil {
		args, err := call.Prepare(ctx)
		if err != nil {
			_ = s.save(func(state *j.Object) { state.Del(call.ID + ":run") })
			return nil, err
		}
		entries := []any{}
		for _, entry := range args.Context {
			var value any
			if entry.Value != nil {
				value = *entry.Value
			}
			entries = append(entries, j.New("key", entry.Key, "value", value))
		}
		missing := make([]any, len(args.Missing))
		for i, path := range args.Missing {
			missing[i] = path
		}
		prepared = j.New("args", args.Args, "env", wireObject(args.Env), "missing", missing, "context", entries)
		frame.Set("prepared", prepared)
		if err := s.a.p.x.retainInvocationFrame(s.a.p.x.host.ObservationContext(), s.a.p.user, frame); err != nil {
			return nil, err
		}
	}
	var output string
	var failure error
	for {
		output, failure = s.execute(ctx, call.Method, frame, prepared)
		var unavailable *conversations.JobStorageError
		if !errors.As(failure, &unavailable) || ctx.Err() != nil {
			break
		}
		if err := executionPause(s.a.p.x.host.ObservationContext(), 250*time.Millisecond, nil); err != nil {
			return nil, err
		}
	}
	if failure != nil {
		var uncertain interface{ OutcomeUnknown() bool }
		unknown := frame.Get("outcomeUnknown") == true || errors.As(failure, &uncertain) && uncertain.OutcomeUnknown()
		if unknown {
			failure = &conversations.JobOutcomeUnknown{Err: failure}
		}
		clear, err := s.a.p.x.handler.playbookInterpret("helper-clear-intent", kind, ctx.Err() != nil, unknown, frame.Get("dispatched") == true)
		if err == nil && clear == true {
			if err := s.save(func(state *j.Object) { state.Del(call.ID + ":run") }); err != nil {
				return nil, err
			}
			if err := s.a.releaseFrame(s.a.p.x.host.ObservationContext(), frame); err != nil {
				return nil, err
			}
		}
		return nil, failure
	}
	publications = nil
	if rows := values(objectValue(frame.Get("playbookAgent")).Get("publications")); len(rows) > 0 {
		publications = string(j.Encode(rows))
	}
	if err := s.save(func(state *j.Object) {
		if publications != nil {
			state.Set(call.ID+":publications", publications)
		}
		state.Set(call.ID, output)
	}); err != nil {
		return nil, err
	}
	return finish(output)
}

func (s *playbookScript) execute(ctx context.Context, method string, frame, prepared *j.Object) (string, error) {
	if reply := objectValue(frame.Get("completed")); reply != nil {
		return stringValue(reply.Get("value")), nil
	}
	args := values(j.Clone(prepared.Get("args")))
	missingFirst := false
	for _, value := range values(prepared.Get("missing")) {
		path := values(value)
		var current any = args
		if method == "run" && len(path) == 3 && contextNumber(path[0]) == 1 && path[1] == "env" {
			continue
		}
		if len(path) == 1 && contextNumber(path[0]) == 0 {
			missingFirst = true
		}
		for i, key := range path {
			last := i == len(path)-1
			switch node := current.(type) {
			case []any:
				at := int(contextNumber(key))
				if at < 0 || at >= len(node) {
					break
				}
				if last {
					node[at] = nil
				} else {
					current = node[at]
				}
			case *j.Object:
				field := stringValue(key)
				if last {
					node.Del(field)
				} else {
					current = node.Get(field)
				}
			}
		}
	}
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	options := objectValue(arg(1))
	if method == "tool" || method == "toolResult" {
		options = objectValue(arg(2))
	}
	if seconds := contextNumber(options.Get("timeoutSeconds")); seconds > 0 && (method == "prompt" || method == "magi" || method == "tool") {
		var cancel context.CancelCauseFunc
		ctx, cancel = context.WithCancelCause(ctx)
		message := fmt.Errorf("call timed out after %gs", seconds)
		if method == "tool" {
			message = fmt.Errorf("Tool %s timed out after %gs", j.Quote(stringValue(arg(0))), seconds)
		}
		timer := time.AfterFunc(time.Duration(seconds*float64(time.Second)), func() { cancel(message) })
		defer func() { timer.Stop(); cancel(nil) }()
	}
	readPrompt := func() (string, error) {
		file := stringValue(arg(0))
		if !filepath.IsAbs(file) {
			file = filepath.Join(s.dir, file)
		}
		value, err := s.a.p.x.handler.playbookInterpret("read-text", file)
		if err != nil {
			return "", err
		}
		entries := []any{}
		for _, value := range values(prepared.Get("context")) {
			entry := objectValue(value)
			replacement := entry.Get("value")
			if replacement == nil {
				replacement = ","
			}
			entries = append(entries, []any{entry.Get("key"), replacement})
		}
		value, err = s.a.p.x.handler.playbookInterpret("prompt-context", value, entries)
		return stringValue(value), err
	}
	dispatch := func(name string, input *j.Object, context *j.Object) (any, error) {
		if frame.Has("toolReply") {
			return frame.Get("toolReply"), nil
		}
		frame.Set("dispatched", true)
		e := s.a.exposure(ctx)
		e.toolContext = context
		result, err := e.dispatch(name, input, stringValue(frame.Get("semantic")), s.a.owner, nil, 0)
		if err == nil {
			frame.Set("toolReply", result)
			frame.Set("playbookAgent", j.New("publications", []any{j.New("name", name, "callId", frame.Get("semantic"), "owner", s.a.owner)}))
			err = s.a.p.x.retainInvocationFrame(s.a.p.x.host.ObservationContext(), s.a.p.user, frame)
		}
		return result, err
	}
	output, failure := func() (string, error) {
		switch method {
		case "finish":
			result := j.New("type", "playbook-result")
			if len(args) > 0 && !missingFirst {
				result.Set("result", arg(0))
			}
			return string(j.Encode(result)), nil
		case "prompt":
			prompt, err := readPrompt()
			if err != nil {
				return "", err
			}
			effect := j.New("prompt", prompt, "scope", s.a.scope, "context", s.a.toolContext, "stepId", strings.TrimSuffix(filepath.Base(stringValue(arg(0))), ".md"), "reasoningEffort", s.a.route.Get("effectiveReasoningEffort"))
			for _, key := range []string{"systemPrompt", "temperature", "useTools"} {
				if options.Has(key) {
					effect.Set(key, options.Get(key))
				}
			}
			if options.Has("reasoningEffort") {
				effect.Set("reasoningEffort", response.ModelReasoning(j.New("settings", s.a.settings, "selectedEffort", options.Get("reasoningEffort"))).Get("effort"))
				context := s.a.toolContext.Copy()
				context.Set("agentRuntime", objectValue(context.Get("agentRuntime")).Copy().Merge(j.New("reasoningEffort", effect.Get("reasoningEffort"))))
				effect.Set("context", context)
			}
			frame.Set("dispatched", true)
			reply, err := s.a.p.x.nativePlaybookPrompt(ctx, j.New("id", frame.Get("callId"), "direct", true, "owner", s.a.owner), frame, effect, stringValue(frame.Get("semantic"))+":prompt", s.emit)
			if err != nil {
				return "", err
			}
			value, err := providerOutcome(reply)
			if err != nil {
				return "", err
			}
			out := stringValue(objectValue(value).Get("result"))
			if j.Trim(out) == "" {
				return "", fmt.Errorf("Prompt %s produced no output", j.Quote(stringValue(arg(0))))
			}
			if options.Get("outputType") == "json" {
				value, err = s.a.p.x.handler.playbookInterpret("output", out)
				out = stringValue(value)
			}
			return out, err
		case "run":
			return s.run(ctx, frame, prepared, stringValue(arg(0)), options)
		case "magi":
			prompt, err := readPrompt()
			if err != nil {
				return "", err
			}
			effort := options.Get("reasoningEffort")
			if effort == nil {
				effort = s.a.route.Get("effectiveReasoningEffort")
			}
			result, err := dispatch("consult_magi", j.New("prompt", prompt, "reasoning_effort", effort), s.a.toolContext)
			if err != nil {
				return "", err
			}
			return s.a.p.x.handler.toolResultText(result)
		case "tool", "toolResult":
			name := stringValue(arg(0))
			if method == "toolResult" {
				definitions, err := s.a.exposure(ctx).registry("definitions", nil)
				if err != nil {
					return "", err
				}
				builtin := false
				for _, value := range toolDefinitionNames(values(definitions)) {
					builtin = builtin || value == name
				}
				if !builtin {
					return "", fmt.Errorf("Unknown tool: %s", name)
				}
			}
			input := objectValue(arg(1)).Copy()
			input, err := s.a.p.x.handler.playbookToolArguments(s.a.p.user, name, input, s.a.toolContext, s.a.owner)
			if err != nil {
				return "", err
			}
			var result any
			if frame.Has("toolReply") {
				result = frame.Get("toolReply")
			} else if method == "toolResult" && truthy(options.Get("durable")) {
				if s.a.runID == "" {
					return "", errors.New("Durable tools require a durable playbook run")
				}
				e := s.a.exposure(ctx)
				if _, err = e.policy("authorize", j.New("name", name)); err == nil {
					frame.Set("dispatched", true)
					result, err = e.dispatchQueued(s.a.p.x, j.New("name", name, "args", input, "callId", frame.Get("semantic"), "owner", s.a.owner, "dependencies", []any{}), s.a.toolContext.Copy(), "")
					if err == nil {
						frame.Set("toolReply", result)
						err = s.a.p.x.retainInvocationFrame(s.a.p.x.host.ObservationContext(), s.a.p.user, frame)
					}
				}
			} else {
				result, err = dispatch(name, input, s.a.toolContext)
			}
			if err != nil {
				return "", err
			}
			if method == "toolResult" {
				if result == nil {
					return "", fmt.Errorf("Tool %s does not return a structured result", j.Quote(name))
				}
				if _, ok := result.(string); ok {
					return "", fmt.Errorf("Tool %s does not return a structured result", j.Quote(name))
				}
				return string(j.Encode(result)), nil
			}
			return s.a.p.x.handler.toolResultText(result)
		case "runPlaybook":
			return s.nested(ctx, frame, stringValue(arg(0)), objectValue(arg(1)))
		case "imageSource", "videoSource":
			value, err := s.a.mediaSource(ctx, method, arg(0))
			return string(j.Encode(value)), err
		case "renderImage", "renderVideo":
			kind := "image"
			if method == "renderVideo" {
				kind = "video"
			}
			if s.a.target.Get("id") != "generate-clara-"+kind || s.a.runID == "" {
				return "", errors.New("Media rendering requires its durable playbook")
			}
			permission := "generate_" + kind
			if kind == "image" && objectValue(arg(0)).Get("operation") == "edit" {
				permission = "edit_image"
			}
			if _, err := s.a.exposure(ctx).policy("authorize", j.New("name", permission)); err != nil {
				return "", err
			}
			profile, err := s.a.p.x.profile(s.a.p.user)
			if err != nil {
				return "", err
			}
			resources := []any{}
			if kind == "video" {
				resources = []any{"host:gpu-b60"}
			}
			job, err := profile.Dispatch(ctx, j.New("name", kind+"_render", "args", arg(0), "callId", frame.Get("semantic"), "owner", s.a.owner, "resources", resources, "dependencies", []any{}))
			if err != nil {
				return "", err
			}
			return string(j.Encode(chatJobResult(job))), nil
		}
		return "", errors.New("Unknown native playbook helper")
	}()
	if failure == nil {
		frame.Set("completed", j.New("value", output))
	}
	if err := s.a.p.x.retainInvocationFrame(s.a.p.x.host.ObservationContext(), s.a.p.user, frame); err != nil {
		return output, err
	}
	return output, failure
}

func (s *playbookScript) run(ctx context.Context, frame, prepared *j.Object, file string, options *j.Object) (string, error) {
	h := s.a.p.x.handler
	value, err := h.playbookInterpret("script-input", file, options, j.New("playbookDir", s.dir, "workDir", s.a.cwd, "env", prepared.Get("env"), "userId", s.a.p.user, "claraDir", h.root, "appRoot", h.appRoot))
	if err != nil {
		return "", err
	}
	input := objectValue(value)
	frame.Set("dispatched", true)
	deletions := map[string]bool{}
	for _, key := range objectValue(input.Get("env")).Keys() {
		if inputValue := objectValue(input.Get("env")).Get(key); inputValue == nil && objectValue(prepared.Get("env")).Has(key) && objectValue(prepared.Get("env")).Get(key) == nil {
			deletions[key] = true
		}
	}
	for _, key := range objectValue(options.Get("env")).Keys() {
		deletions[key] = false
	}
	for _, value := range values(prepared.Get("missing")) {
		path := values(value)
		if len(path) == 3 && contextNumber(path[0]) == 1 && path[1] == "env" {
			deletions[stringValue(path[2])] = true
		}
	}
	environment := j.New()
	for _, key := range objectValue(input.Get("env")).Keys() {
		if deletions[key] {
			environment.Set(key, nil)
		} else {
			environment.Set(key, j.String(objectValue(input.Get("env")).Get(key)))
		}
	}
	seconds := math.Max(0, math.Floor(contextNumber(input.Get("timeout"))))
	if strings.HasSuffix(strings.ToLower(file), ".py") || strings.HasSuffix(strings.ToLower(file), ".sh") {
		value, err := s.a.physical(ctx, frame, j.New("kind", "playbook-process", "request", j.New("file", "/bin/sh", "args", []any{"-c", input.Get("command")}, "cwd", input.Get("cwd"), "env", environment, "timeoutMs", seconds*1000)))
		if err != nil {
			return "", err
		}
		result := objectValue(value)
		if result.Get("cancelled") == true {
			return "", context.Cause(ctx)
		}
		if result.Get("timedOut") == true {
			return "", fmt.Errorf("shell command timed out after %gs", seconds)
		}
		if result.Get("exitCode") == nil || contextNumber(result.Get("exitCode")) != 0 {
			return "", fmt.Errorf("Script %s exited with code %s: %s", j.Quote(file), j.String(result.Get("exitCode")), stringValue(result.Get("stderr")))
		}
		return stringValue(result.Get("stdout")), nil
	}
	if seconds > 0 {
		var cancel context.CancelCauseFunc
		ctx, cancel = context.WithCancelCause(ctx)
		timer := time.AfterFunc(time.Duration(seconds*float64(time.Second)), func() { cancel(fmt.Errorf("shell command timed out after %gs", seconds)) })
		defer func() { timer.Stop(); cancel(nil) }()
	}
	env := map[string]string{}
	for _, key := range environment.Keys() {
		if environment.Get(key) != nil {
			env[key] = stringValue(environment.Get(key))
		}
	}
	path := file
	if !filepath.IsAbs(path) {
		path = filepath.Join(s.dir, path)
	}
	var stdout, stderr strings.Builder
	moduleCtx, stopModule := context.WithCancelCause(ctx)
	defer stopModule(nil)
	overflow := false
	sequence := 0
	err = javascript.Run(moduleCtx, javascript.Options{Filename: path, CWD: stringValue(input.Get("cwd")), Env: env, Module: true,
		Output: func(stream, text string) {
			target := &stdout
			if stream == "stderr" {
				target = &stderr
			}
			remaining := process.DefaultMaxBuffer - target.Len()
			if len(text) > remaining {
				text = text[:remaining]
				overflow = true
				stopModule(errors.New("Command output exceeded 8 MiB"))
			}
			target.WriteString(text)
		},
		Spawn: func(ctx context.Context, command process.Command) (process.Output, error) {
			sequence++
			return s.a.spawn(ctx, frame, sequence, command)
		}})
	if overflow {
		return "", fmt.Errorf("Script %s exited with code null: %s\nCommand output exceeded 8 MiB", j.Quote(file), stderr.String())
	}
	if err != nil {
		if ctx.Err() != nil {
			return "", context.Cause(ctx)
		}
		var exit *javascript.ExitError
		if errors.As(err, &exit) {
			return "", fmt.Errorf("Script %s exited with code %d: %s", j.Quote(file), exit.Code, stderr.String())
		}
		return "", fmt.Errorf("Script %s exited with code 1: %s%w", j.Quote(file), stderr.String(), err)
	}
	return stdout.String(), nil
}
