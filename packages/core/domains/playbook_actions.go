package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"path/filepath"
	"strings"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	playbooks "github.com/aristath/go-playbook-runtime"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

type playbookAction struct {
	frame      *j.Object
	done       chan struct{}
	checkpoint error
}

// The cursor's capabilities share the existing response, invocation and physical
// provider owners. Only the canonical cursor may acknowledge their receipts.
type playbookActions struct {
	p                                                           *playbookPump
	ctx                                                         context.Context
	request, target, settings, scope, route, owner, toolContext *j.Object
	cwd, lease                                                  string
	runID, invocationID                                         string
	handles                                                     []any
	mu                                                          sync.Mutex
	calls                                                       map[any]*playbookAction
	controls                                                    map[string][]*playbookAction
}

func (h *Handler) playbookInterpret(op string, args ...any) (any, error) {
	reply := h.definitions.Execute(j.New("domain", "interpretation", "op", op, "args", args))
	return playbookValue(reply)
}

func playbookValue(reply *j.Object) (any, error) {
	if problem := objectValue(reply.Get("error")); problem != nil {
		return nil, invocationFailure(problem)
	}
	return reply.Get("value"), nil
}

func (p *playbookPump) prepareActions(ctx context.Context, request, prepared *j.Object) (*playbookActions, error) {
	h := p.x.handler
	expanded := workspace.Expand(j.New("op", "expandSettings", "value", request.Get("settings"), "root", h.root,
		"home", filepath.Dir(h.root), "workspace", filepath.Join(h.root, "users", p.user), "playbooks", filepath.Join(h.root, "playbooks")))
	if expanded.Has("error") {
		return nil, errors.New(stringValue(expanded.Get("error")))
	}
	a := &playbookActions{p: p, ctx: p.x.host.ObservationContext(), request: prepared, settings: objectValue(expanded.Get("result")), target: objectValue(prepared.Get("target")),
		runID: stringValue(p.frame.Get("runId")), invocationID: stringValue(p.frame.Get("callId")), calls: map[any]*playbookAction{}, controls: map[string][]*playbookAction{}}
	a.scope = objectValue(prepared.Get("scope"))
	if a.scope == nil {
		a.scope = j.New("profile", "playbooks")
	}
	a.scope = a.scope.Copy().Merge(j.New("settings", a.settings))
	if _, err := a.exposure(ctx).policy("authorize-playbook", j.New("playbook", request.Get("playbook"))); err != nil {
		return nil, err
	}
	if a.target == nil {
		value, err := h.playbookInterpret("target", request.Get("playbook"))
		if err != nil {
			return nil, err
		}
		a.target = objectValue(value)
	}
	var err error
	runtime := objectValue(p.frame.Get("runtime"))
	a.route = objectValue(runtime.Get("route"))
	if a.route == nil {
		a.route, err = response.ModelRoute(j.New("settings", a.settings, "kind", "playbook", "profile", a.scope.Get("profile"),
			"selectedEffort", prepared.Get("reasoningEffort"), "connection", response.SubconsciousConnection(a.settings)))
	}
	if err != nil {
		return nil, err
	}
	a.settings.Merge(objectValue(a.route.Get("overrides")))
	resolved, err := a.path("resolvePlaybookCwd", a.target.Get("id"), j.New("cwd", a.target.Get("cwd")))
	if err != nil {
		return nil, err
	}
	a.cwd = stringValue(resolved)
	workspace := stringValue(a.settings.Get("workspace"))
	if workspace == "" {
		workspace = filepath.Join(h.root, "users", p.user)
	}
	a.owner = j.New("userId", p.user, "runId", a.runID, "playbookRunId", a.runID,
		"profile", a.scope.Get("profile"), "sessionId", a.scope.Get("sessionId"), "workspace", workspace)
	levels, _ := settings.ReasoningOptions(a.settings)
	skills := runtime.Get("skills")
	if runtime == nil {
		reply, failure := h.chatInstruction("list-skills", "")
		if failure != nil {
			return nil, failure
		}
		skills = reply.Get("result")
	}
	a.lease = "playbook:" + a.invocationID
	if _, err = h.chatMCP(a.ctx, p.user, "acquire", j.New("id", a.lease, "configs", a.settings.Get("mcpServers"))); err != nil {
		return nil, err
	}
	if ctx.Err() == nil && runtime == nil {
		if _, err = h.chatMCP(ctx, p.user, "initial", j.New("id", a.lease)); err != nil && ctx.Err() == nil {
			_, _ = h.chatMCP(p.x.host.ObservationContext(), p.user, "release", j.New("id", a.lease))
			return nil, err
		}
	}
	if runtime == nil {
		snapshot, failure := h.chatMCP(p.x.host.ObservationContext(), p.user, "snapshot", j.New("id", a.lease))
		if failure != nil {
			_, _ = h.chatMCP(p.x.host.ObservationContext(), p.user, "release", j.New("id", a.lease))
			return nil, failure
		}
		a.handles = values(objectValue(snapshot).Get("handles"))
		p.frame.Set("runtime", j.New("route", a.route, "skills", skills, "handles", a.handles))
		if err := p.retain(); err != nil {
			return nil, err
		}
	} else {
		a.handles = values(runtime.Get("handles"))
	}
	a.toolContext = j.New("profile", a.scope.Get("profile"), "sessionId", a.scope.Get("sessionId"), "reasoningLevels", levels,
		"modelFacing", false, "agentRunner", true,
		"playbookId", a.target.Get("id"), "playbookRunId", a.runID, "skills", skills,
		"permissionScope", a.scope, "executionHost", p.x.node, "executionCwd", h.appRoot, "pathsPrepared", true,
		"agentRuntime", j.New("client", a.route.Get("client"), "model", a.route.Get("model"), "mcpHandles", a.handles, "playbookCwd", a.cwd,
			"reasoningEffort", a.route.Get("effectiveReasoningEffort"), "reasoningSettings", a.settings))
	for _, key := range []string{"parentJobId", "parentIteration"} {
		if request.Has(key) {
			a.toolContext.Set(key, request.Get(key))
			a.owner.Set(key, request.Get(key))
		}
	}
	return a, nil
}

func (p *playbookPump) runNative(ctx context.Context, request *j.Object) (string, error) {
	var actions *playbookActions
	status, failure := p.run(ctx, request, func(prepared *j.Object, emit func(*j.Object) error) error {
		a, err := p.prepareActions(ctx, request, prepared)
		if err != nil {
			return err
		}
		actions = a
		defer func() {
			if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				return
			}
			for {
				_, err := p.x.handler.chatMCP(p.x.host.ObservationContext(), p.user, "release", j.New("id", a.lease))
				if err == nil || executionPause(p.x.host.ObservationContext(), 250*time.Millisecond, nil) != nil {
					return
				}
			}
		}()
		statePath := a.target.Get("statePath")
		if truthy(statePath) {
			statePath, err = a.path("expandPath", statePath, nil)
			if err != nil {
				return err
			}
		}
		resume := objectValue(prepared.Get("resume"))
		observe := func(state *j.Object) error {
			if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				return conversations.ErrJobDetached
			}
			return p.observeCursor(state)
		}
		publish := func(event *j.Object) error {
			if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				return conversations.ErrJobDetached
			}
			return emit(event)
		}
		return playbooks.RunExecution(p.x.host.ObservationContext(), ctx, j.New("executionId", p.frame.Get("callId"), "steps", a.target.Get("steps"), "outputs", prepared.Get("outputs"),
			"resume", resume.Get("outputs"), "interrupted", resume.Get("interrupted"), "statePath", statePath, "runId", p.frame.Get("runId"), "cwd", a.cwd),
			playbooks.ExecutionHost{Execute: a.execute, Emit: publish, Checkpointed: a.checkpointed, Acknowledge: a.acknowledge, SyntaxError: a.syntaxError, Resume: objectValue(p.frame.Get("cursor")), Observe: observe})
	})
	if failure == nil && actions != nil {
		actions.mu.Lock()
		controls := []string{}
		for id := range actions.controls {
			controls = append(controls, id)
		}
		actions.mu.Unlock()
		for _, id := range controls {
			actions.acknowledge(id)
		}
	}
	if failure == nil {
		if actions == nil {
			actions = &playbookActions{p: p}
		}
		failure = actions.finishSavedActions(stringValue(p.frame.Get("callId")))
	}
	return status, failure
}

// JSON diagnostics are pure and share the native codec; they need no physical
// request, provider receipt or legacy host.
func (a *playbookActions) syntaxError(raw string) (string, error) {
	return j.JSONSyntaxError(raw), nil
}

func (a *playbookActions) finishSavedActions(invocation string) error {
	if !containsString([]string{"done", "error", "cancelled"}, stringValue(objectValue(a.p.frame.Get("completed")).Get("status"))) {
		return nil
	}
	ctx := a.p.x.host.ObservationContext()
	value, err := a.p.x.handler.callback(ctx, "domainObservations", a.p.user, nil)
	if err != nil {
		return conversations.JobStorageUnavailable(err.Error())
	}
	active, ok := objectValue(value).Get("active").([]any)
	if !ok {
		return conversations.JobStorageUnavailable("Playbook receipt observations remain unavailable")
	}
	frames := map[string]*j.Object{}
	for _, value := range active {
		frame := objectValue(value)
		if frame.Get("domain") == "playbook-action" && frame.Get("user") == a.p.user && strings.HasPrefix(stringValue(frame.Get("callId")), invocation+":action:") {
			frames[stringValue(frame.Get("callId"))] = frame
		}
	}
	var confirmed func(*j.Object) bool
	confirmed = func(frame *j.Object) bool {
		if frame == nil {
			return true // Already acknowledged by its checkpoint.
		}
		if frame.Get("outcomeUnknown") == true {
			return false
		}
		completed, physical := objectValue(frame.Get("completed")), objectValue(frame.Get("physicalReply"))
		problem := objectValue(physical.Get("failure"))
		// A returned tool value is a known outcome even when the helper then
		// rejects its representation (for example toolResult on plain text).
		// Once the parent is terminal, its publication can be acknowledged.
		known := completed.Has("value") && !completed.Has("error") || frame.Has("toolReply")
		if !known &&
			!(physical.Get("status") == "done" && problem.Get("outcomeUnknown") != true && problem.Get("storage") != true && problem.Get("retryable") != true) {
			return false
		}
		for _, child := range values(frame.Get("processes")) {
			if !confirmed(frames[stringValue(child)]) {
				return false
			}
		}
		return true
	}
	unsettled := false
	for _, value := range active {
		frame := objectValue(value)
		if frame == nil || frames[stringValue(frame.Get("callId"))] != frame {
			continue
		}
		if !confirmed(frame) {
			unsettled = true
			continue
		}
		if err := a.releaseFrame(ctx, frame); err != nil {
			return conversations.JobStorageUnavailable(err.Error())
		}
	}
	a.p.mu.Lock()
	defer a.p.mu.Unlock()
	if !unsettled && a.p.frame.Get("domain") == "playbook-execution" && a.p.frame.Get("record") == nil {
		// Keep the original request binding and terminal result, so a late
		// observer cannot redispatch it after live replay expires. Once every
		// action is acknowledged, its cursor and preparation are no longer work.
		for _, field := range []string{"cursor", "prepared", "runtime", "recordOutcome", "recordSequence", "terminal"} {
			a.p.frame.Del(field)
		}
		return a.p.retainLocked()
	}
	return nil
}

func (a *playbookActions) path(op string, value any, extra *j.Object) (any, error) {
	resolved := []any{}
	for {
		q := j.New("domain", "paths", "op", op, "user", a.p.user, "value", value, "resolver", true, "resolved", resolved)
		if a.owner != nil {
			q.Set("context", j.New("workspace", a.owner.Get("workspace"), "playbookId", a.target.Get("id"), "playbookCwd", a.cwd))
		}
		reply := a.p.x.handler.privateDomainCall(a.ctx, q.Merge(extra))
		if reply.Has("error") {
			return toolInvocationResult(reply)
		}
		if !reply.Has("cwd") {
			return reply.Get("result"), nil
		}
		id := stringValue(reply.Get("cwd"))
		definition, err := a.p.x.handler.toolPlaybook(j.New(), id)
		if err != nil {
			return nil, err
		}
		cwd := a.p.x.handler.privateDomainCall(a.ctx, j.New("domain", "paths", "op", "resolvePlaybookCwd", "user", a.p.user, "value", id, "cwd", definition.Get("cwd")))
		if cwd.Has("error") {
			return toolInvocationResult(cwd)
		}
		resolved = append(resolved, cwd.Get("result"))
	}
}

func (a *playbookActions) frame(call, step *j.Object) (*playbookAction, error) {
	semantic := stringValue(call.Get("path")) + "/" + stringValue(step.Get("id"))
	id := a.invocationID + ":action:" + semantic + ":" + stringValue(call.Get("operation"))
	if call.Has("iteration") {
		id += fmt.Sprintf(":%g", contextNumber(call.Get("iteration")))
	}
	frame := j.New("domain", "playbook-action", "user", a.p.user, "callId", id, "runId", a.runID, "semantic", semantic)
	entry := &playbookAction{done: make(chan struct{})}
	a.mu.Lock()
	a.calls[call.Get("id")] = entry
	control := stringValue(call.Get("control"))
	a.controls[control] = append(a.controls[control], entry)
	a.mu.Unlock()
	frame, err := a.lookupFrame(id, frame)
	if err != nil {
		return nil, err
	}
	entry.frame = frame
	return entry, nil
}

func (a *playbookActions) lookupFrame(id string, fallback *j.Object) (*j.Object, error) {
	ctx := a.p.x.host.ObservationContext()
	var value any
	for {
		var err error
		value, err = a.p.x.handler.callback(ctx, "domainObservations", a.p.user, j.New("lookupCall", id))
		if err == nil {
			break
		}
		if executionPause(ctx, 250*time.Millisecond, nil) != nil {
			return nil, conversations.ErrJobDetached
		}
	}
	for _, value := range values(objectValue(value).Get("active")) {
		previous := objectValue(value)
		if previous.Get("callId") == id {
			if previous.Get("domain") != "playbook-action" || previous.Get("user") != a.p.user {
				return nil, errors.New("Playbook action belongs to its original invocation")
			}
			return previous, nil
		}
	}
	return fallback, nil
}

func (a *playbookActions) checkpointed(call *j.Object, failure error) {
	a.mu.Lock()
	entry := a.calls[call.Get("id")]
	delete(a.calls, call.Get("id"))
	a.mu.Unlock()
	if entry != nil {
		entry.checkpoint = failure
		if failure == nil && call.Get("failed") == true && call.Get("dispatched") == true {
			entry.checkpoint = errors.New("The original action intent remains available for recovery")
		}
		close(entry.done)
	}
}

func (a *playbookActions) acknowledge(control string) {
	a.mu.Lock()
	entries := append([]*playbookAction{}, a.controls[control]...)
	delete(a.controls, control)
	a.mu.Unlock()
	ctx := a.p.x.host.ObservationContext()
	for _, entry := range entries {
		select {
		case <-entry.done:
		case <-ctx.Done():
			return
		}
		if entry.checkpoint != nil || entry.frame == nil {
			continue
		}
		for {
			err := a.releaseFrame(ctx, entry.frame)
			if err == nil {
				break
			}
			if executionPause(ctx, 250*time.Millisecond, nil) != nil {
				return
			}
		}
	}
}

func (a *playbookActions) releaseFrame(ctx context.Context, frame *j.Object) error {
	for _, value := range values(frame.Get("processes")) {
		child, err := a.lookupFrame(stringValue(value), nil)
		if err != nil {
			return err
		}
		if child != nil {
			if err := a.releaseFrame(ctx, child); err != nil {
				return err
			}
		}
	}
	if err := a.p.x.releasePlaybookAgent(ctx, a.p.user, frame); err != nil {
		return err
	}
	if physical := objectValue(frame.Get("physical")); physical != nil {
		reply, err := a.p.x.providerRequest(ctx, a.p.user, j.New("command", "ack", "id", physical.Get("id"), "receipt", physical.Get("receipt")))
		if err != nil {
			return err
		}
		if reply.Get("status") != "missing" {
			return conversations.JobStorageUnavailable("Playbook process acknowledgement remains pending")
		}
	}
	if nested := objectValue(frame.Get("nested")); nested != nil {
		if _, err := a.p.x.handler.callback(ctx, "domainObservations", a.p.user, j.New("settled", nested.Get("callId"))); err != nil {
			return err
		}
	}
	_, err := a.p.x.handler.callback(ctx, "domainObservations", a.p.user, j.New("settled", frame.Get("callId")))
	return err
}

func (a *playbookActions) physical(ctx context.Context, frame, effect *j.Object) (any, error) {
	x := a.p.x
	reply := objectValue(frame.Get("physicalReply"))
	if reply == nil {
		job := j.New("id", frame.Get("callId"), "direct", true, "owner", a.owner)
		var err error
		reply, err = x.waitProvider(ctx, job, "tool-effect", j.New("operation", "tool-effect", "job", job, "effect", effect))
		if err != nil {
			return nil, err
		}
		frame.Set("physicalReply", reply)
		frame.Set("physical", j.New("id", x.providerID(job, "tool-effect"), "receipt", reply.Get("receipt")))
		if err := x.retainInvocationFrame(x.host.ObservationContext(), a.p.user, frame); err != nil {
			return nil, err
		}
	}
	return providerOutcome(reply)
}

func (a *playbookActions) exposure(ctx context.Context) *chatExposure {
	return &chatExposure{h: a.p.x.handler, ctx: ctx, user: a.p.user, settings: a.settings, scope: a.scope, toolContext: a.toolContext, pinned: true, handles: a.handles}
}

func (a *playbookActions) admit(control *playbooks.ExecutionControl, call, step *j.Object, emit func(*j.Object) error) (func(), error) {
	label := playbookEventKey(j.New("id", step.Get("id"), "loopPath", call.Get("path")))
	if a.request.Get("agentWorkOwned") == true {
		return func() {}, nil
	}
	if a.request.Get("ignoreAgentIdle") == true || conversations.IsInnerProfile(stringValue(a.scope.Get("profile"))) {
		kind := "playbook"
		if conversations.IsInnerProfile(stringValue(a.scope.Get("profile"))) {
			kind = "inner"
		}
		return a.p.x.handler.beginAgentWork(kind, label), nil
	}
	control.Pause()
	defer control.Start()
	waiting := false
	warned := false
	for {
		facts, err := a.p.x.handler.contextProvider(control.Context, a.p.user, "agent-idle-facts", nil)
		f := objectValue(facts)
		if _, ok := f.Get("active").([]any); !ok || !f.Has("latestChatMessageAt") {
			err = conversations.JobStorageUnavailable("Agent admission facts are unavailable; the playbook remains pending")
		}
		if err != nil {
			if !warned {
				log.Printf("Playbook retains its agent admission while observations recover: %v", err)
				warned = true
			}
			if executionPause(control.Context, 250*time.Millisecond, nil) != nil {
				return nil, context.Cause(control.Context)
			}
			continue
		}
		busy := false
		for _, value := range append(values(f.Get("active")), a.p.x.handler.nativeAgentWork()...) {
			if objectValue(value).Get("kind") != "inner" {
				busy = true
			}
		}
		latest := f.Get("latestChatMessageAt")
		if latest != nil && contextNumber(latest)+float64((10*time.Minute)/time.Millisecond) > float64(time.Now().UnixMilli()) {
			busy = true
		}
		if !busy {
			if release := a.p.x.handler.beginIdlePlaybookWork(label); release != nil {
				return release, nil
			}
		}
		if !waiting {
			if err := emit(j.New("type", "node:waiting", "id", step.Get("id"), "label", step.Get("label"), "reason", "agent_idle")); err != nil {
				return nil, err
			}
			waiting = true
		}
		if err := executionPause(control.Context, time.Second, nil); err != nil {
			return nil, context.Cause(control.Context)
		}
	}
}

func (a *playbookActions) execute(call, step *j.Object, control *playbooks.ExecutionControl, emit func(*j.Object) error) (string, error) {
	entry, err := a.frame(call, step)
	if err != nil {
		return "", err
	}
	frame, x, h := entry.frame, a.p.x, a.p.x.handler
	if completed := objectValue(frame.Get("completed")); completed != nil {
		call.Set("dispatched", completed.Get("dispatched"))
		if completed.Has("error") {
			return stringValue(completed.Get("value")), errors.New(stringValue(completed.Get("error")))
		}
		return stringValue(completed.Get("value")), nil
	}
	execute := func() (string, error) {
		input := objectValue(call.Get("input"))
		pairs := []any{}
		outputs := objectValue(input.Get("outputs"))
		for _, key := range outputs.Keys() {
			pairs = append(pairs, []any{key, outputs.Get(key)})
		}
		substitute := func(value any) (string, error) {
			result, err := h.playbookInterpret("substitute", value, pairs, input.Get("items"))
			return stringValue(result), err
		}
		token := func(text string) error { return emit(j.New("type", "node:token", "id", step.Get("id"), "text", text)) }
		if call.Get("operation") == "loop-source" {
			path, err := a.path("expandPath", input.Get("path"), nil)
			if err != nil {
				return "", err
			}
			value, err := h.playbookInterpret("read-text", path)
			return stringValue(value), err
		}
		if call.Get("operation") == "condition" || step.Get("type") == "prompt" {
			var prompt string
			var err error
			if call.Get("operation") == "condition" {
				key := "playbooks.condition_prompt"
				if truthy(input.Get("context")) {
					key += "_with_context"
				}
				prompt, err = h.llmString(key, map[string]any{"context": input.Get("context"), "question": input.Get("question")})
			} else {
				prompt, err = substitute(objectValue(step.Get("config")).Get("prompt"))
			}
			if err != nil {
				return "", err
			}
			release, err := a.admit(control, call, step, emit)
			if err != nil {
				return "", err
			}
			defer release()
			call.Set("dispatched", true)
			control.Start()
			job := j.New("id", frame.Get("callId"), "callId", frame.Get("semantic"), "direct", true, "owner", a.owner)
			reply, err := x.nativePlaybookPrompt(control.Context, job, frame, j.New("prompt", prompt, "context", a.toolContext,
				"scope", a.scope, "stepId", step.Get("id"), "reasoningEffort", a.route.Get("effectiveReasoningEffort")), stringValue(frame.Get("semantic"))+":prompt", emit)
			if err != nil {
				return "", err
			}
			value, err := providerOutcome(reply)
			return stringValue(objectValue(value).Get("result")), err
		}
		if step.Get("type") == "shell" {
			return a.shell(call, step, control, frame, substitute, token)
		}
		if step.Get("type") == "orchestrator" {
			return a.script(call, step, control, frame, emit)
		}
		if step.Get("type") == "tool" || step.Get("type") == "magi" {
			name, args := "consult_magi", j.New()
			usesCwd := false
			if step.Get("type") == "tool" {
				value, err := h.playbookInterpret("tool-input", step, pairs, input.Get("items"))
				if err != nil {
					return "", err
				}
				name, args = stringValue(objectValue(value).Get("toolName")), objectValue(objectValue(value).Get("args"))
				used, err := a.path("valueUsesPlaybookCwd", args, nil)
				if err != nil {
					return "", err
				}
				usesCwd = used == true
				value, err = a.path("expandToolArguments", args, j.New("tool", name))
				if err != nil {
					return "", err
				}
				args = objectValue(value)
				if err := token(strings.Repeat("─", 60) + "\n[TOOL CALL] " + name + "\n" + string(j.Pretty(args)) + "\n"); err != nil {
					return "", err
				}
			} else {
				prompt, err := substitute(objectValue(step.Get("config")).Get("prompt"))
				if err != nil {
					return "", err
				}
				args = j.New("prompt", prompt, "reasoning_effort", a.route.Get("effectiveReasoningEffort"))
			}
			call.Set("dispatched", true)
			control.Start()
			e := a.exposure(control.Context)
			if step.Get("type") == "tool" {
				e.toolContext = e.toolContext.Copy().Merge(j.New("invocationId", fmt.Sprintf("%s:%s:%s", a.runID, stringValue(call.Get("path")), stringValue(step.Get("id")))))
			}
			result := frame.Get("toolReply")
			if !frame.Has("toolReply") {
				dispatchName, err := e.playbookToolName(name)
				if err != nil {
					return "", err
				}
				if usesCwd {
					if _, err := h.playbookInterpret("ensure-workspace", a.cwd); err != nil {
						return "", err
					}
				}
				result, err = e.dispatch(dispatchName, args, stringValue(frame.Get("semantic")), a.owner, nil, 0)
				if err != nil {
					return "", err
				}
				frame.Set("toolReply", result)
				frame.Set("playbookAgent", j.New("publications", []any{j.New("name", dispatchName, "callId", frame.Get("semantic"), "owner", a.owner)}))
				if err := x.retainInvocationFrame(x.host.ObservationContext(), a.p.user, frame); err != nil {
					return "", err
				}
			}
			text, err := h.toolResultText(result)
			if err != nil {
				return "", err
			}
			prefix := ""
			if step.Get("type") == "tool" {
				prefix = strings.Repeat("─", 60) + "\n[TOOL RESULT] " + name + "\n"
			}
			textForStream := text
			if step.Get("type") == "tool" {
				textForStream = prefix + text + "\n"
			}
			if err := token(textForStream); err != nil {
				return text, nil
			}
			return text, nil
		}
		return "", errors.New("Unsupported host execution call")
	}
	var output string
	var failure error
	for {
		output, failure = execute()
		var unavailable *conversations.JobStorageError
		if !errors.As(failure, &unavailable) || control.Context.Err() != nil {
			break
		}
		if err := executionPause(x.host.ObservationContext(), 250*time.Millisecond, nil); err != nil {
			return output, err
		}
	}
	if failure == nil {
		frame.Set("completed", j.New("value", output, "dispatched", call.Get("dispatched")))
	}
	if err := x.retainInvocationFrame(x.host.ObservationContext(), a.p.user, frame); err != nil {
		return output, err
	}
	return output, failure
}

func (a *playbookActions) shell(call, step *j.Object, control *playbooks.ExecutionControl, frame *j.Object, substitute func(any) (string, error), token func(string) error) (string, error) {
	h := a.p.x.handler
	authorize := func() error {
		_, err := a.exposure(control.Context).policy("authorize", j.New("name", "run_shell"))
		return err
	}
	if err := authorize(); err != nil {
		return "", err
	}
	config := objectValue(step.Get("config"))
	prepare := func(value any) (string, error) {
		base, err := a.path("expandBasePath", value, nil)
		if err != nil {
			return "", err
		}
		text, err := substitute(base)
		if err != nil {
			return "", err
		}
		value, err = a.path("expandPlaybookCwdPath", text, nil)
		return stringValue(value), err
	}
	command, err := prepare(config.Get("command"))
	if err != nil {
		return "", err
	}
	rawCwd := config.Get("cwd")
	if rawCwd == nil {
		rawCwd = "PLAYBOOK_CWD"
	}
	cwd, err := prepare(rawCwd)
	if err != nil {
		return "", err
	}
	hr := strings.Repeat("─", 60)
	start := hr + "\n[SHELL]\n$ " + command + "\n"
	if cwd != "" {
		start += "(cwd: " + cwd + ")\n"
	}
	if err := token(start + hr + "\n"); err != nil {
		return "", err
	}
	if _, err := h.playbookInterpret("ensure-workspace", a.cwd); err != nil {
		return "", err
	}
	if err := authorize(); err != nil {
		return "", err
	}
	seconds := math.Max(0, math.Floor(contextNumber(config.Get("timeout"))))
	call.Set("dispatched", true)
	control.Start()
	value, err := a.physical(control.Context, frame, j.New("kind", "shell", "command", command, "cwd", cwd, "timeoutMs", seconds*1000,
		"env", j.New("CLARA_USER_ID", a.p.user, "CLARA_DATA_DIR", h.root, "CLARA_APP_ROOT", h.appRoot)))
	if err != nil {
		return "", err
	}
	result := objectValue(value)
	if result.Get("cancelled") == true {
		if control.Context.Err() != nil {
			return "", context.Cause(control.Context)
		}
		return "", errors.New("Shell command cancelled")
	}
	if result.Get("timedOut") == true {
		if control.Context.Err() != nil {
			return "", context.Cause(control.Context)
		}
		return "", fmt.Errorf("shell command timed out after %gs", seconds)
	}
	output, err := h.shellOutput(stringValue(result.Get("stdout")), stringValue(result.Get("stderr")), result.Get("exitCode"))
	if err != nil {
		return "", err
	}
	if err := token(output + "\n" + hr + "\n"); err != nil {
		return output, nil
	}
	if result.Get("exitCode") == nil {
		return output, errors.New("Shell command ended without an exit code")
	}
	if contextNumber(result.Get("exitCode")) != 0 {
		return output, fmt.Errorf("Shell command exited with code %g", contextNumber(result.Get("exitCode")))
	}
	return output, nil
}
