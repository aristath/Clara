package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"slices"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	response "github.com/aristath/go-llm-response"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) retainedChat(ctx context.Context, user, id string) (*j.Object, error) {
	value, err := h.callback(ctx, "domainObservations", user, j.New("lookupCall", "chat-runtime:"+user+":"+id))
	if err != nil {
		return nil, err
	}
	for _, value := range values(objectValue(value).Get("active")) {
		frame := objectValue(value)
		if frame.Get("domain") == "chat-runtime" && frame.Get("user") == user && frame.Get("runId") == id {
			return objectValue(j.Clone(frame)), nil
		}
	}
	return nil, nil
}

func (h *Handler) retainChat(ctx context.Context, frame *j.Object) error {
	frame.Set("version", contextNumber(frame.Get("version"))+1)
	frame.Set("executionHost", h.chatOwner)
	warned := false
	for {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		if h.executionClosing.Load() {
			return conversations.ErrJobDetached
		}
		if _, err := h.callback(ctx, "domainObservations", stringValue(frame.Get("user")), j.New("pending", frame, "ackOnly", true)); err == nil {
			return nil
		} else if !warned {
			log.Printf("Background chat %s retains its original continuation: %v", frame.Get("runId"), err)
			warned = true
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

// Background producers use ordinary chat admission. Its existing opaque
// invocation retains the original body before registration can be acknowledged.
func (h *Handler) startThinkingChat(ctx context.Context, user, id string, body *j.Object) (*j.Object, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	frame, err := h.retainedChat(ctx, user, id)
	if err != nil {
		return nil, err
	}
	if frame == nil {
		state, err := h.liveRuns.Snapshot(user, id)
		if err != nil {
			return nil, err
		}
		if state != nil {
			if state.Get("status") != "running" {
				return state, nil
			}
			return nil, &conversations.JobOutcomeUnknown{Err: errors.New("Running background chat is awaiting its original invocation")}
		}
		frame = j.New("domain", "chat-runtime", "callId", "chat-runtime:"+user+":"+id, "user", user, "runId", id, "sessionId", body.Get("sessionId"), "body", body,
			"lease", chatLeaseID(h.chatOwner, id), "requests", []any{})
		if err := h.retainChat(ctx, frame); err != nil {
			return nil, err
		}
	} else if !j.DeepEqual(frame.Get("body"), body) {
		return nil, errors.New("Accepted background chat belongs to its original input")
	}
	state, err := h.startPersistentChat(ctx, user, id, body)
	if err == nil && state.Get("status") != "running" {
		h.chatInvocation(user, id, body) // A terminal replay may still own receipt cleanup.
	}
	return state, err
}

// These are the ordinary interpreter's context objects, not a second history or
// policy store. Message identities preserve active/transient protection on resume.
func (f *chatForeground) captureChat(ctx context.Context, loop *j.Object) error {
	c, e := f.c, f.c.exposure
	entries, identities := []any{}, map[*j.Object]int{}
	for _, raw := range f.messages.current {
		message := objectValue(raw)
		identity, known := identities[message]
		if !known {
			identity = len(entries)
			identities[message] = identity
		}
		entries = append(entries, j.New("message", message, "identity", float64(identity), "reference", f.messages.references[message],
			"active", slices.Contains(f.messages.active, raw), "transient", slices.Contains(f.messages.transient, raw),
			"activeSource", f.messages.activeSources[objectValue(f.messages.references[message]).Get("messageId")]))
	}
	f.retained.Set("loop", loop)
	f.retained.Set("context", j.New("settings", c.settings, "classification", c.classification, "route", c.route, "agent", c.agent, "skill", c.skill,
		"workspace", c.workspace, "modelWindow", c.modelWindow, "temperature", c.temperature, "frame", c.frame,
		"workingState", c.workingState, "assembled", c.assembled.Without("cleanMessages", "references", "frame", "omittedMessages", "autonomyInputIndices"), "initialOmissions", c.initialOmissions,
		"exposure", j.New("scope", e.scope, "toolContext", e.toolContext, "bindings", e.bindings, "handles", e.handles,
			"states", e.states, "discovered", e.discovered, "used", e.used, "songyaTypes", e.songyaTypes, "pinned", e.pinned, "acknowledgements", e.acknowledgements)))
	f.retained.Set("state", j.New("messages", entries, "omitted", f.messages.omitted, "prepared", f.prepared, "tools", f.tools, "steered", f.steered,
		"accepted", f.accepted, "failures", f.failures, "window", f.window, "streamStart", float64(f.streamStart), "attemptStart", float64(f.attemptStart),
		"attempt", float64(f.attempt), "requestIndex", f.requestIndex))
	return c.h.retainChat(ctx, f.retained)
}

// Cleanup follows a retained continuation. Losing its acknowledgement must
// retry that cleanup, not turn accepted model/tool work into a failed chat.
func (f *chatForeground) checkpointChat(loop *j.Object) error {
	warned := false
	for {
		err := f.advanceChatCheckpoint(loop)
		if err == nil {
			return nil
		}
		if f.c.ctx.Err() != nil {
			return context.Cause(f.c.ctx)
		}
		if errors.Is(err, conversations.ErrJobDetached) {
			return err
		}
		if !warned {
			log.Printf("Background chat %s retains its checkpoint during cleanup: %v", f.id, err)
			warned = true
		}
		if err := executionPause(f.c.ctx, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

func (f *chatForeground) advanceChatCheckpoint(loop *j.Object) error {
	c, e := f.c, f.c.exposure
	if err := f.captureChat(c.ctx, loop); err != nil {
		return err
	}
	// The new continuation no longer replays earlier publications. Only now may
	// their existing receipts and completed physical handles be acknowledged.
	if err := e.flushAcknowledgements(); err != nil {
		return err
	}
	if loop.Get("phase") == "step" {
		if err := f.acknowledgeChatRequests(c.ctx); err != nil {
			return err
		}
	}
	acks := []any{}
	if err := f.snapshot(); err != nil {
		return err
	}
	for _, key := range objectValue(f.run.Get("receipts")).Keys() {
		if strings.HasPrefix(key, "retained:"+f.id+":") {
			acks = append(acks, key)
		}
	}
	if len(acks) > 0 {
		reply := c.h.liveRuns.Call(c.ctx, j.New("command", "phase", "phase", f.run.Get("phase"), "userId", c.user, "id", f.id, "executionHost", f.host, "ack", acks))
		if reply.Has("error") {
			return errors.New(stringValue(reply.Get("error")))
		}
	}
	return nil
}

func (f *chatForeground) restoreChat() {
	c, state, saved := f.c, objectValue(f.retained.Get("state")), objectValue(f.retained.Get("context"))
	c.settings, c.classification, c.route = objectValue(saved.Get("settings")), objectValue(saved.Get("classification")), objectValue(saved.Get("route"))
	c.agent, c.skill, c.frame, c.workingState, c.assembled = objectValue(saved.Get("agent")), objectValue(saved.Get("skill")), objectValue(saved.Get("frame")), objectValue(saved.Get("workingState")), objectValue(saved.Get("assembled"))
	c.workspace, c.modelWindow, c.temperature, c.initialOmissions = stringValue(saved.Get("workspace")), saved.Get("modelWindow"), saved.Get("temperature"), contextNumber(saved.Get("initialOmissions"))
	e := objectValue(saved.Get("exposure"))
	c.exposure = &chatExposure{h: c.h, ctx: c.ctx, user: c.user, lease: stringValue(f.retained.Get("lease")), settings: c.settings, scope: objectValue(e.Get("scope")), toolContext: objectValue(e.Get("toolContext")),
		bindings: values(e.Get("bindings")), handles: values(e.Get("handles")), states: values(e.Get("states")), discovered: values(e.Get("discovered")), used: values(e.Get("used")), songyaTypes: objectValue(e.Get("songyaTypes")), pinned: e.Get("pinned") == true,
		deferAcks: true, acknowledgements: values(e.Get("acknowledgements"))}
	f.messages = &chatMessages{c: c, references: map[*j.Object]any{}, activeSources: map[any]bool{}, omitted: contextNumber(state.Get("omitted"))}
	identities := map[float64]*j.Object{}
	for _, raw := range values(state.Get("messages")) {
		entry := objectValue(raw)
		identity := contextNumber(entry.Get("identity"))
		message := identities[identity]
		if message == nil {
			message = objectValue(entry.Get("message"))
			identities[identity] = message
		}
		f.messages.current = append(f.messages.current, message)
		f.messages.references[message] = entry.Get("reference")
		if entry.Get("activeSource") == true {
			f.messages.activeSources[objectValue(entry.Get("reference")).Get("messageId")] = true
		}
		if entry.Get("active") == true {
			f.messages.active = append(f.messages.active, message)
		}
		if entry.Get("transient") == true {
			f.messages.transient = append(f.messages.transient, message)
		}
	}
	f.prepared, f.tools, f.steered, f.accepted, f.failures = objectValue(state.Get("prepared")), values(state.Get("tools")), values(state.Get("steered")), values(state.Get("accepted")), values(state.Get("failures"))
	f.window, f.streamStart, f.attemptStart, f.attempt, f.requestIndex = contextNumber(state.Get("window")), int(contextNumber(state.Get("streamStart"))), int(contextNumber(state.Get("attemptStart"))), int(contextNumber(state.Get("attempt"))), state.Get("requestIndex")
}

func (f *chatForeground) retainedRequest(ctx context.Context, input *j.Object, emit response.Emit, callback response.Callback) error {
	x, err := f.c.h.chatExecutionOwner(ctx, f.c.user, j.New())
	if err != nil {
		return err
	}
	operation := fmt.Sprintf("chat:request:%g", contextNumber(f.requestIndex))
	requests := values(f.retained.Get("requests"))
	var selected *j.Object
	for _, value := range requests {
		if request := objectValue(value); request.Get("operation") == operation {
			selected = request
		}
	}
	if selected == nil {
		selected = j.New("operation", operation, "input", input.Copy().Merge(j.New("background", f.background)))
		f.retained.Set("requests", append(requests, selected))
		if err := f.c.h.retainChat(ctx, f.retained); err != nil {
			return err
		}
	}
	job := j.New("id", f.id, "direct", true, "owner", j.New("userId", f.c.user, "sessionId", f.c.session))
	id := x.providerID(job, operation)
	reply, err := x.waitProviderProgress(ctx, job, operation, j.New("operation", "tool-effect", "job", job, "effect", j.New("kind", "chat-model-request", "request", selected.Get("input"))), func(event *j.Object) error {
		if event.Get("type") != "model-callback" {
			return emit(event)
		}
		value, err := callback(objectValue(event.Get("event")))
		if err != nil {
			return err
		}
		for {
			if errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				return conversations.ErrJobDetached
			}
			_, err := x.providerRequest(x.host.ObservationContext(), f.c.user, j.New("command", "control", "id", id, "control", j.New("type", "return", "id", event.Get("id"), "value", value)))
			if err == nil {
				return nil
			}
			if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
				return err
			}
		}
	})
	if reply != nil {
		selected.Set("receipt", reply.Get("receipt"))
		if failure := f.c.h.retainChat(ctx, f.retained); failure != nil {
			return failure
		}
	}
	if err == nil {
		_, err = providerOutcome(reply)
	}
	return err
}

func (f *chatForeground) acknowledgeChatRequests(ctx context.Context) error {
	x, err := f.c.h.chatExecutionOwner(ctx, f.c.user, j.New())
	if err != nil {
		return err
	}
	job := j.New("id", f.id)
	for _, value := range values(f.retained.Get("requests")) {
		request := objectValue(value)
		if !request.Has("receipt") {
			observation, err := x.providerRequest(ctx, f.c.user, j.New("command", "status", "id", x.providerID(job, stringValue(request.Get("operation")))))
			if err != nil {
				return err
			}
			switch observation.Get("status") {
			case "missing":
				continue
			case "done":
				request.Set("receipt", observation.Get("receipt"))
			default:
				state, err := f.c.h.liveRuns.Snapshot(f.c.user, f.id)
				if err != nil {
					return err
				}
				if state.Get("status") != "running" {
					_, _ = x.providerRequest(ctx, f.c.user, j.New("command", "cancel", "id", x.providerID(job, stringValue(request.Get("operation")))))
				}
				return conversations.JobStorageUnavailable("Accepted model request still owns its physical handle")
			}
		}
		if _, err := x.providerRequest(ctx, f.c.user, j.New("command", "ack", "id", x.providerID(job, stringValue(request.Get("operation"))), "receipt", request.Get("receipt"))); err != nil {
			return err
		}
	}
	f.retained.Set("requests", []any{})
	if err := f.c.h.retainChat(ctx, f.retained); err != nil {
		return err
	}
	return nil
}

func (f *chatForeground) retainChatOutcome(status, message string) error {
	f.retained.Set("outcome", j.New("status", status, "error", message))
	if f.messages != nil {
		return f.captureChat(f.c.h.done, objectValue(f.retained.Get("loop")))
	}
	return f.c.h.retainChat(f.c.h.done, f.retained)
}

func (f *chatForeground) finishRetainedChat() error {
	if f.c.exposure != nil {
		if err := f.c.exposure.flushAcknowledgements(); err != nil {
			return err
		}
	}
	if err := f.acknowledgeChatRequests(f.c.h.done); err != nil {
		return err
	}
	if _, err := f.c.h.chatMCP(f.c.h.done, f.c.user, "release", j.New("id", f.retained.Get("lease"))); err != nil {
		return err
	}
	_, err := f.c.h.callback(f.c.h.done, "domainObservations", f.c.user, j.New("settled", f.retained.Get("callId"), "ackOnly", true))
	return err
}

func retainedChatMatches(frame, state *j.Object, root string) bool {
	return frame.Get("domain") == "chat-runtime" && frame.Get("user") == state.Get("userId") && frame.Get("runId") == state.Get("id") && frame.Get("sessionId") == state.Get("sessionId") &&
		state.Get("directory") == filepath.Join(root, "users", stringValue(frame.Get("user")), "chats")
}
