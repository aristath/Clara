package domains

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The selected playbook runtime remains attached to the invocation. Reuse the
// native response loop, context and tool owners without creating a chat session.
func (x *executionRuntime) nativePlaybookAgent(ctx context.Context, job, frame, effect *j.Object, operation string) (*j.Object, error) {
	return x.nativePlaybookModel(ctx, job, frame, effect, operation, nil)
}

func (x *executionRuntime) nativePlaybookModel(ctx context.Context, job, frame, effect *j.Object, operation string, emit func(*j.Object) error) (*j.Object, error) {
	return x.retainModelExchange(ctx, frame, operation, func(start func() error) (any, error) {
		h, user := x.handler, jobUser(job)
		retained := objectValue(frame.Get("playbookAgent"))
		if retained == nil {
			retained = j.New("operation", operation, "leases", []any{}, "publications", []any{}, "requests", []any{})
			frame.Set("playbookAgent", retained)
		}
		retain := func() error { return x.retainInvocationFrame(x.host.ObservationContext(), user, frame) }
		if emit != nil {
			if err := emit(j.New("type", "agent-begin", "replay", retained.Get("began") == true)); err != nil {
				return nil, err
			}
			retained.Set("began", true)
			if err := retain(); err != nil {
				return nil, err
			}
		}
		// Publication ownership belongs to this parent invocation. Child jobs
		// must settle their own canonical receipts through the shared job host.
		toolContext := objectValue(effect.Get("context")).Without("callerPublication", "publicationJobId")
		toolContext.Set("modelFacing", true)
		runtime := objectValue(toolContext.Get("agentRuntime"))
		handles, ok := runtime.Get("mcpHandles").([]any)
		if !ok {
			return nil, errors.New("Selected MCP connection snapshot is unavailable")
		}
		scope := objectValue(effect.Get("scope")).Copy()
		loaded := h.setting(user, "load", nil)
		if loaded.Has("error") {
			return nil, conversations.JobStorageUnavailable(stringValue(loaded.Get("error")))
		}
		settings := objectValue(loaded.Get("result"))
		if scope.Get("profile") == nil {
			scope.Set("profile", toolContext.Get("profile"))
		}
		if scope.Get("settings") == nil {
			scope.Set("settings", settings)
		}
		parentJob := toolContext.Get("parentJobId")
		if frame.Get("toolInvocation") != nil {
			parentJob = job.Get("id")
		}
		if parentJob != nil {
			toolContext.Set("parentJobId", parentJob)
		}
		e := &chatExposure{h: h, ctx: ctx, user: user, scope: scope, toolContext: toolContext,
			settings: settings.Copy().Merge(j.New("mcpServers", []any{})), pinned: true, handles: handles}
		for index, value := range e.handles {
			handle := objectValue(value)
			generation := stringValue(handle.Get("generation"))
			if generation == "" {
				return nil, errors.New("Selected MCP connection is unavailable")
			}
			id := "playbook-agent:" + string(j.Encode([]any{h.root, user, job.Get("id"), operation, index}))
			found := false
			for _, previous := range values(retained.Get("leases")) {
				found = found || previous == id
			}
			if !found {
				retained.Set("leases", append(values(retained.Get("leases")), id))
			}
			if err := retain(); err != nil {
				return nil, err
			}
			if _, err := h.chatMCP(ctx, user, "retain-generation", j.New("id", id, "generation", generation)); err != nil {
				return nil, err
			}
			e.states = append(e.states, j.New("name", handle.Get("name"), "status", "available"))
		}
		window, err := response.Metadata(ctx, "metadata-context", j.New("client", runtime.Get("client"), "model", runtime.Get("model")))
		if err != nil {
			return nil, err
		}
		modelWindow := float64(64000)
		if n, ok := window.(float64); ok {
			modelWindow = n
		}
		budget := chatcontext.ResultContextBudget(modelWindow)
		owner := objectValue(job.Get("owner")).Copy()
		owner.Merge(j.New("userId", user, "profile", scope.Get("profile"), "parentJobId", parentJob))
		if toolContext.Has("playbookRunId") {
			owner.Set("playbookRunId", toolContext.Get("playbookRunId"))
		}
		workingState := j.New()
		background := false
		releaseInference := func() {
			if background {
				h.backgroundModels.Add(-1)
				background = false
			}
		}
		defer releaseInference()
		beginInference := func() error {
			if err := start(); err != nil {
				return err
			}
			if conversations.IsInnerProfile(stringValue(scope.Get("profile"))) && !background {
				h.backgroundModels.Add(1)
				background = true
			}
			return nil
		}
		request := j.New("model", runtime.Get("model"), "contextWindow", modelWindow)
		for _, key := range []string{"temperature", "reasoningEffort"} {
			if effect.Has(key) {
				request.Set(key, effect.Get(key))
			}
		}
		limit, err := h.llmString("tool_results.omitted_too_large", map[string]any{"size": "{{size}}", "limit": "{{limit}}"})
		if err != nil {
			return nil, err
		}
		result, lastTool, seen := "", stringValue(retained.Get("lastTool")), append([]any{}, values(retained.Get("toolsSeen"))...)
		input := j.New("client", runtime.Get("client"), "request", request,
			"messages", []any{j.New("role", "system", "content", ""), j.New("role", "user", "content", effect.Get("prompt"))},
			"options", j.New("onLoopDetected", emit != nil), "resultLimitTemplate", limit, "templateDirectory", filepath.Join(h.root, "model-templates"))
		if current := objectValue(retained.Get("request")); current != nil {
			input.Merge(j.New("messages", current.Get("messages"), "rounds", current.Get("round")))
		}
		published, skipped := 0, 0
		err = response.ExecuteAgentWithRequest(ctx, input, func(event *j.Object) error {
			published++
			replay := published <= skipped
			if event.Get("type") == "agent-event" {
				part := objectValue(event.Get("event"))
				if part.Get("kind") == "tool-start" && !replay {
					seen = append(seen, objectValue(part.Get("call")).Get("name"))
				}
				if part.Get("kind") == "tool-result" {
					lastTool = stringValue(objectValue(part.Get("message")).Get("content"))
				}
			}
			if event.Get("type") == "agent-result" {
				final := objectValue(event.Get("result"))
				result = stringValue(final.Get("content"))
				if final.Get("stoppedReason") == "max_rounds" {
					message, err := h.llmString("tool_errors.tool_loop.max_rounds", map[string]any{"max_rounds": final.Get("rounds")})
					if err != nil {
						return err
					}
					return errors.New(message)
				}
			}
			if emit != nil {
				if err := emit(event.Copy().Merge(j.New("replay", replay))); err != nil {
					return err
				}
			}
			if replay {
				return nil
			}
			retained.Set("toolsSeen", seen)
			retained.Set("lastTool", lastTool)
			objectValue(retained.Get("request")).Set("published", published)
			return retain()
		}, func(data *j.Object) (*j.Object, error) {
			switch data.Get("type") {
			case "prepare":
				published, skipped = 0, 0
				if current := objectValue(retained.Get("request")); current.Has("prepared") && contextNumber(current.Get("round")) == contextNumber(data.Get("round")) {
					skipped = int(contextNumber(current.Get("published")))
					return objectValue(current.Get("prepared")), beginInference()
				}
				tools, err := e.definitions("visible")
				if err != nil {
					return nil, err
				}
				if effect.Get("useTools") == false {
					tools = []any{}
				}
				available, err := e.definitions("catalog")
				if err != nil {
					return nil, err
				}
				working, err := h.contextWorkingMemory(user, j.New("directory", filepath.Join(h.root, "users", user, "chats"), "sessionId", toolContext.Get("sessionId"), "scope", scope, "maxBytes", budget, "state", workingState))
				if err != nil {
					return nil, err
				}
				workingState = objectValue(objectValue(working).Get("state"))
				frame, err := h.systemContext(ctx, user, j.New("kind", "tool", "settings", settings, "toolsEnabled", effect.Get("useTools") != false,
					"workspace", owner.Get("workspace"), "permissionScope", scope, "workingMemory", objectValue(working).Get("value"),
					"additionalSystemPrompt", effect.Get("systemPrompt"), "playbookId", toolContext.Get("playbookId"), "playbookCwd", runtime.Get("playbookCwd"),
					"visibleTools", toolDefinitionNames(tools), "availableTools", toolDefinitionNames(available), "discoveryToolNames", []any{"tools_list"}, "mcpHandles", e.handles))
				if err != nil {
					return nil, err
				}
				contextFrame, err := chatcontext.NewSystemContextFrame(frame)
				if err != nil {
					return nil, err
				}
				messages := append([]any{}, values(data.Get("messages"))...)
				messages[0] = j.New("role", "system", "content", contextFrame.Render("header", 0, false))
				c := &chatExecutionContext{h: h, user: user, session: stringValue(toolContext.Get("sessionId"))}
				bounded := &chatMessages{c: c, current: messages, references: map[*j.Object]any{}}
				if err := bounded.bound(budget); err != nil {
					return nil, err
				}
				reserved := chatcontext.Reserve(modelWindow, nil)
				mandatory := []any{}
				for _, message := range bounded.current {
					if role := objectValue(message).Get("role"); role == "system" || role == "user" {
						mandatory = append(mandatory, message)
					}
				}
				if err := chatcontext.AssertBudget(mandatory, tools, modelWindow, reserved); err != nil {
					return nil, err
				}
				projected, err := h.selectSystemContext(ctx, user, j.New("frame", frame, "messages", bounded.current, "retrieveMemories", false,
					"options", j.New("tokenLimit", modelWindow-chatcontext.Margin(modelWindow)-reserved, "tools", tools)))
				if err != nil {
					return nil, err
				}
				wire := []any{}
				for at, index := range values(projected.Get("indices")) {
					wire = append(wire, selectedContextMessage(bounded.current, projected, int(contextNumber(index)), values(projected.Get("messages"))[at]))
				}
				if err := chatcontext.AssertBudget(wire, tools, modelWindow, reserved); err != nil {
					return nil, err
				}
				prepared := j.New("request", j.New("messages", wire, "tools", tools))
				retained.Set("request", j.New("round", data.Get("round"), "messages", data.Get("messages"), "prepared", prepared, "published", 0))
				if err := retain(); err != nil {
					return nil, err
				}
				return prepared, beginInference()
			case "call-ids":
				releaseInference()
				for previous := h.toolSequence.Load(); previous < uint64(contextNumber(retained.Get("toolSequence"))); previous = h.toolSequence.Load() {
					if h.toolSequence.CompareAndSwap(previous, uint64(contextNumber(retained.Get("toolSequence")))) {
						break
					}
				}
				current := objectValue(retained.Get("request"))
				if current.Has("calls") {
					return j.New("calls", current.Get("calls")), nil
				}
				calls := values(data.Get("calls"))
				for _, value := range calls {
					call := objectValue(value)
					if !truthy(call.Get("id")) {
						call.Set("id", fmt.Sprintf("acc-%d", h.toolSequence.Add(1)))
					}
				}
				current.Set("calls", calls)
				retained.Set("toolSequence", h.toolSequence.Load())
				return j.New("calls", calls), retain()
			case "turn":
				names := []any{}
				for _, value := range values(data.Get("calls")) {
					names = append(names, objectValue(value).Get("name"))
				}
				return j.New(), e.complete(names)
			case "tool":
				if effect.Get("useTools") == false {
					return j.New("error", "Tools are disabled for this prompt"), nil
				}
				call := objectValue(data.Get("call"))
				name, id := stringValue(call.Get("name")), stringValue(job.Get("callId"))+"/"+stringValue(call.Get("id"))
				args, err := h.playbookToolArguments(user, name, objectValue(data.Get("args")), toolContext, owner)
				if err != nil {
					return h.playbookToolError(name, err)
				}
				if immediateTool(name) {
					found := false
					for _, value := range values(retained.Get("publications")) {
						found = found || objectValue(value).Get("callId") == id
					}
					if !found {
						retained.Set("publications", append(values(retained.Get("publications")), j.New("name", name, "callId", id, "owner", owner)))
					}
					if err := retain(); err != nil {
						return nil, err
					}
				}
				output, err := e.dispatch(name, args, id, owner, nil, budget)
				if err != nil {
					return h.playbookToolError(name, err)
				}
				text, err := h.toolResultText(output)
				if err != nil {
					return h.playbookToolError(name, err)
				}
				result := objectValue(output)
				observations := []any{}
				if result != nil && result.Get("ok") != true {
					text = "Error: " + text
				} else if result != nil {
					media, err := h.projectContextMessage(ctx, user, j.New("toolMedia", true, "parts", result.Get("attachments")))
					if err != nil {
						return h.playbookToolError(name, err)
					}
					observations = values(media.Get("messages"))
				}
				input := j.New("sessionId", toolContext.Get("sessionId"), "toolCallId", call.Get("id"), "result", text, "maxContextBytes", budget)
				for _, key := range []string{"resultId", "resultUpdatedAt"} {
					if result.Has(key) {
						input.Set(key, result.Get(key))
					}
				}
				saved, err := e.toolResults("materialize-context", j.New("input", input))
				if err != nil {
					text = chatcontext.BoundedResult(text, result.Get("resultId"), budget)
				} else {
					text = stringValue(objectValue(saved).Get("contextResult"))
				}
				return j.New("result", j.New("text", text, "observations", observations)), nil
			case "loop":
				if emit != nil {
					return j.New(), emit(data)
				}
				return j.New(), nil
			default:
				return nil, errors.New("Unknown native agent callback")
			}
		}, func(ctx context.Context, request *j.Object, output response.Emit, callback response.Callback) error {
			current := objectValue(retained.Get("request"))
			physical := objectValue(current.Get("physical"))
			if physical == nil {
				physical = j.New("operation", fmt.Sprintf("%s:request:%g", operation, contextNumber(current.Get("round"))), "input", request)
				current.Set("physical", physical)
				if err := retain(); err != nil {
					return err
				}
			}
			reply, err := x.waitProviderProgress(ctx, job, stringValue(physical.Get("operation")), j.New("operation", "tool-effect", "job", job,
				"effect", j.New("kind", "playbook-model-request", "request", physical.Get("input"))), func(event *j.Object) error {
				if event.Get("type") == "loop" {
					_, err := callback(event)
					return err
				}
				return output(event)
			})
			if err != nil && reply == nil {
				return err
			}
			found := false
			id := x.providerID(job, stringValue(physical.Get("operation")))
			for _, value := range values(retained.Get("requests")) {
				found = found || objectValue(value).Get("id") == id
			}
			if !found {
				retained.Set("requests", append(values(retained.Get("requests")), j.New("id", id, "receipt", reply.Get("receipt"))))
			}
			if err := retain(); err != nil {
				return err
			}
			if err != nil {
				return err
			}
			_, err = providerOutcome(reply)
			return err
		})
		if emit != nil && j.Trim(result) == "" {
			result = lastTool
		}
		return j.New("result", result, "toolsSeen", seen), err
	})
}

func (x *executionRuntime) nativePlaybookPrompt(ctx context.Context, job, frame, effect *j.Object, operation string, emit func(*j.Object) error) (*j.Object, error) {
	header, pending, turn := false, "", int(contextNumber(objectValue(objectValue(frame.Get("playbookAgent")).Get("request")).Get("round")))
	replaying := false
	hr := strings.Repeat("─", 60)
	token := func(text string) error {
		if replaying {
			return nil
		}
		return emit(j.New("type", "node:token", "id", effect.Get("stepId"), "text", text))
	}
	flush := func() error {
		text := pending
		pending = ""
		if text != "" {
			return token(text)
		}
		return nil
	}
	reply, err := x.nativePlaybookModel(ctx, job, frame, effect, operation, func(event *j.Object) error {
		replaying = event.Get("replay") == true
		if event.Get("type") == "agent-begin" && !header {
			header = true
			if system := stringValue(effect.Get("systemPrompt")); system != "" {
				if err := token(hr + "\n[SYSTEM]\n" + system + "\n"); err != nil {
					return err
				}
			}
			return token(hr + "\n[PROMPT]\n" + stringValue(effect.Get("prompt")) + "\n" + hr + "\n[RESPONSE]\n")
		}
		if event.Get("type") == "loop" {
			pending = "\n[loop detected; response stopped]\n"
			if event.Get("willRetry") == true {
				pending = "\n[loop detected; retrying response]\n"
			}
		}
		if event.Get("type") != "agent-event" {
			return nil
		}
		part := objectValue(event.Get("event"))
		switch part.Get("kind") {
		case "content", "tool-start", "tool-result":
			if err := flush(); err != nil {
				return err
			}
		default:
			return nil
		}
		switch part.Get("kind") {
		case "content":
			return token(stringValue(part.Get("text")))
		case "tool-start":
			call := objectValue(part.Get("call"))
			return token("\n" + hr + "\n[TOOL CALL] " + stringValue(call.Get("name")) + "\n" + stringValue(call.Get("arguments")) + "\n")
		case "tool-result":
			turn++
			return token(hr + "\n[TOOL RESULT] " + stringValue(objectValue(part.Get("call")).Get("name")) + "\n" + stringValue(objectValue(part.Get("message")).Get("content")) + "\n" + hr + fmt.Sprintf("\n[RESPONSE %d]\n", turn))
		}
		return nil
	})
	replaying = false
	if err != nil || reply.Get("failure") != nil {
		if failure := flush(); failure != nil {
			return nil, failure
		}
		return reply, err
	}
	if header {
		if err := token("\n" + hr + "\n"); err != nil {
			return nil, err
		}
	}
	return reply, nil
}

func (h *Handler) playbookToolError(name string, err error) (*j.Object, error) {
	text, failure := h.llmString("tool_results.execution_error", map[string]any{"tool_name": name, "error": err.Error()})
	return j.New("result", text), failure
}

func (h *Handler) playbookToolArguments(user, name string, args, toolContext, owner *j.Object) (*j.Object, error) {
	runtime := objectValue(toolContext.Get("agentRuntime"))
	context := j.New("workspace", owner.Get("workspace"), "playbookId", toolContext.Get("playbookId"), "playbookCwd", runtime.Get("playbookCwd"))
	used := h.privateDomainCall(h.done, j.New("domain", "paths", "op", "valueUsesPlaybookCwd", "user", user, "value", args))
	if runtime.Get("playbookCwd") != nil && used.Get("result") == true {
		checked := h.definitions.Execute(j.New("domain", "interpretation", "op", "ensure-workspace", "args", []any{runtime.Get("playbookCwd")}))
		if problem := objectValue(checked.Get("error")); problem != nil {
			return nil, conversations.JobStorageUnavailable(stringValue(problem.Get("message")))
		}
	}
	resolved := []any{}
	for {
		reply := h.privateDomainCall(h.done, j.New("domain", "paths", "op", "expandToolArguments", "tool", name, "value", args,
			"user", user, "context", context, "resolver", true, "resolved", resolved))
		if reply.Has("error") {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		if !reply.Has("cwd") {
			return objectValue(reply.Get("result")), nil
		}
		id := stringValue(reply.Get("cwd"))
		definition, err := h.toolPlaybook(j.New(), id)
		if err != nil {
			return nil, err
		}
		cwd := h.privateDomainCall(h.done, j.New("domain", "paths", "op", "resolvePlaybookCwd", "user", user, "value", id, "cwd", definition.Get("cwd")))
		if cwd.Has("error") {
			return nil, errors.New(stringValue(cwd.Get("error")))
		}
		resolved = append(resolved, cwd.Get("result"))
	}
}

func (x *executionRuntime) releasePlaybookAgent(ctx context.Context, user string, frame *j.Object) error {
	retained := objectValue(frame.Get("playbookAgent"))
	for _, value := range values(retained.Get("publications")) {
		publication := objectValue(value)
		owner := objectValue(publication.Get("owner"))
		e := &chatExposure{h: x.handler, ctx: ctx, user: user, toolContext: j.New("parentJobId", owner.Get("parentJobId"), "modelFacing", false), scope: j.New("profile", owner.Get("profile"))}
		if err := e.acknowledge(stringValue(publication.Get("name")), stringValue(publication.Get("callId")), owner); err != nil {
			return err
		}
	}
	for _, id := range values(retained.Get("leases")) {
		if _, err := x.handler.chatMCP(ctx, user, "release", j.New("id", id)); err != nil {
			return err
		}
	}
	for _, value := range values(retained.Get("requests")) {
		physical := objectValue(value)
		reply, err := x.providerRequest(ctx, user, j.New("command", "ack", "id", physical.Get("id"), "receipt", physical.Get("receipt")))
		if err != nil {
			return err
		}
		if reply.Get("status") != "missing" {
			return conversations.JobStorageUnavailable("Model request acknowledgement remains pending")
		}
	}
	return nil
}
