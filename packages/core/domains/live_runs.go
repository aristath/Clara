package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func (h *Handler) retainLiveRun(ctx context.Context, state *j.Object) error {
	user, id := stringValue(state.Get("userId")), stringValue(state.Get("id"))+":steer-deferred"
	if state.Get("retired") != true && state.Get("status") == "done" && stringValue(state.Get("sessionId")) != "" && contextNumber(state.Get("assistantMessageId")) > 0 {
		_, _ = h.scheduleCompaction(compactEntry{user: user, directory: stringValue(state.Get("directory")), session: stringValue(state.Get("sessionId")), through: contextNumber(state.Get("assistantMessageId")), priority: true})
	}
	if state.Get("retired") != true && state.Get("status") != "running" && len(values(state.Get("steeringQueue"))) > 0 {
		event := j.New("type", "chat.steer.deferred", "scope", "chat", "runId", state.Get("id"), "userId", user,
			"count", len(values(state.Get("steeringQueue"))))
		if stringValue(state.Get("sessionId")) != "" {
			event.Set("sessionId", state.Get("sessionId"))
		}
		if contextNumber(state.Get("assistantMessageId")) != 0 {
			event.Set("assistantMessageId", state.Get("assistantMessageId"))
		}
		h.publishRunActivity(h.done, user, id, event, true)
	}
	if h.effect != nil {
		if _, err := h.callback(ctx, "domainObservations", h.defaultUser, j.New("liveRun", state,
			"conversation", h.conversations.Checkpoint(), "sessionSummaries", h.conversations.SummaryCheckpoint(), "chatCompaction", h.compactionCheckpoint())); err != nil {
			return err
		}
	}
	if state.Get("retired") == true {
		h.forgetRunActivity(user, id)
	}
	if state.Get("status") != "running" {
		h.wakeThinking()
	}
	return nil
}

func (h *Handler) liveRunChanged(user, session, publicationID string) {
	h.queueChatRecall(user, filepath.Join(h.root, "users", user, "chats"), session)
	_ = h.publishConversationRead(h.done, user, session, publicationID)
}

// Live mutations use an asynchronous data client: the surviving host must be
// able to receive the native observation before the operation is acknowledged.
// Go owns both the run and its canonical conversation transition.
func (h *Handler) liveRunCall(ctx context.Context, input *j.Object) (reply *j.Object) {
	defer func() {
		if input.Get("waitForObservation") == true && reply.Get("storage") == true {
			reply.Merge(j.New("next", input.Copy(), "delay", 250))
		}
	}()
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return j.New("error", err.Error())
	}
	request := objectValue(input.Get("request")).Copy()
	if request.Get("command") == "steer" {
		h.executionAdmission.RLock()
		defer h.executionAdmission.RUnlock()
		if h.executionDraining.Load() {
			return j.New("error", "Chat admission is paused while accepted work drains", "status", 503)
		}
	}
	request.Set("userId", user)
	request.Set("executionHost", input.Get("executionHost"))
	switch request.Get("command") {
	case "get", "lookup", "running", "states", "records", "record", "events", "inspection":
		ready, err := h.restoreLiveRead(input)
		if err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
		if !ready {
			return j.New("result", nil, "restoreLiveRuns", true)
		}
		if reply := h.liveViewRead(user, request); reply != nil {
			return reply
		}
	default:
		if err := h.restoreObservations(ctx); err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
		if stringValue(input.Get("executionHost")) != "" {
			x, err := h.executionOwner(ctx, input)
			if err == nil {
				err = h.bindLiveExecution(ctx, x)
			}
			if err != nil {
				return executionFailure(input, err)
			}
			request.Set("executionHost", h.chatOwner)
		}
	}
	if request.Get("command") == "shutdown" {
		h.liveRuns.Call(ctx, j.New("command", "stop-admission"))
		running, err := h.liveRuns.Running("")
		if err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
		for _, value := range running {
			run := objectValue(value)
			reply := h.liveRuns.Call(ctx, j.New("command", "abort", "shutdown", true, "userId", run.Get("userId"), "id", run.Get("id")))
			if reply.Has("error") {
				return reply.Copy().Merge(j.New("next", input.Copy(), "delay", 250))
			}
			go h.cancelLiveRunJobs(stringValue(run.Get("userId")), stringValue(run.Get("id")))
		}
		return j.New("result", running)
	}
	if request.Get("command") == "create" && stringValue(request.Get("id")) == "" {
		// The caller's existing invocation identity survives a lost creation
		// reply. Allocating another ID on replay would start a second run.
		request.Set("id", input.Get("callId"))
	}
	if (request.Get("command") == "create" || request.Get("command") == "steer") && stringValue(request.Get("directory")) == "" {
		request.Set("directory", filepath.Join(h.root, "users", user, "chats"))
	}
	if id := input.Get("callId"); id != nil {
		request.Set("callId", id)
	}
	reply = h.liveRuns.Call(ctx, request)
	if request.Get("command") == "cleanup" {
		h.forgetChatRuns(values(reply.Get("value")))
		if reply.Has("error") {
			reply.Del("value")
		}
	}
	if request.Get("command") == "abort" && reply.Get("value") == true {
		go h.cancelLiveRunJobs(user, stringValue(request.Get("id")))
	}
	if reply.Has("value") {
		reply.Set("result", reply.Get("value"))
		reply.Del("value")
	}
	if reply.Has("run") {
		reply.Set("liveRun", reply.Get("run"))
		reply.Del("run")
	}
	if reply.Get("storage") == true {
		// The same request remains in the existing caller observation. Local
		// publication is retried without replaying inference or tool effects.
		reply.Set("next", input.Copy())
		reply.Set("delay", 250)
	}
	return reply
}

func (h *Handler) bindLiveExecution(ctx context.Context, x *executionRuntime) error {
	h.liveHostMu.Lock()
	defer h.liveHostMu.Unlock()
	h.executionMu.Lock()
	current := h.execution == x
	h.executionMu.Unlock()
	if !current {
		return errors.New("Execution provider lifetime changed; reconnect to the current application")
	}
	if h.chatBound == x.node {
		return nil
	}
	if h.chatBound != "" {
		// A verified replacement transport starts a fresh application lifetime,
		// without replacing native models still owned by this Go process.
		if reply := h.liveRuns.Call(ctx, j.New("command", "start-admission")); reply.Has("error") {
			return errors.New(stringValue(reply.Get("error")))
		}
		h.chatBound = x.node
		return nil
	}
	if err := h.bindNativeChatRuns(ctx); err != nil {
		return err
	}
	h.chatBound = x.node
	return nil
}

func (h *Handler) bindNativeChatRuns(ctx context.Context) error {
	observed, err := h.callback(ctx, "domainObservations", h.defaultUser, nil)
	if err != nil {
		return err
	}
	frames := []*j.Object{}
	for _, value := range values(objectValue(observed).Get("active")) {
		if frame := objectValue(value); frame.Get("domain") == "chat-runtime" {
			frames = append(frames, frame)
		}
	}
	states, err := h.liveRuns.States("")
	if err != nil {
		return err
	}
	retained := []*j.Object{}
	for _, value := range states {
		state := objectValue(value)
		adopt := false
		for _, frame := range frames {
			adopt = adopt || retainedChatMatches(frame, state, h.root)
		}
		if adopt {
			retained = append(retained, state)
			continue
		}
		owner := stringValue(state.Get("executionHost"))
		if owner == "" || owner == h.chatOwner {
			continue
		}
		// A replaced Go process has no model handle. Its stable MCP lease
		// identity is recoverable from the existing retained live observation.
		if _, err := h.chatMCP(ctx, stringValue(state.Get("userId")), "release", j.New("id", chatLeaseID(owner, stringValue(state.Get("id"))))); err != nil {
			return conversations.JobStorageUnavailable(err.Error())
		}
	}
	if err := h.liveRuns.BindHostRetaining(ctx, h.chatOwner, retained); err != nil {
		// The run's recovery timer retains its finishing intent. A damaged
		// conversation must not block the new host's unrelated useful work.
		log.Printf("Interrupted chat publication will retry: %v", err)
	}
	for _, frame := range frames {
		state, err := h.liveRuns.Snapshot(stringValue(frame.Get("user")), stringValue(frame.Get("runId")))
		if err != nil {
			return err
		}
		if state != nil && retainedChatMatches(frame, state, h.root) {
			h.chatInvocation(stringValue(frame.Get("user")), stringValue(frame.Get("runId")), objectValue(frame.Get("body")))
		}
	}
	return nil
}

// A synchronous retained caller cannot answer a callback while blocked on its
// native read. Go requests its opaque observations once after replacement.
// Read policy and selection remain native; the caller only carries the data.
func (h *Handler) restoreLiveRead(input *j.Object) (bool, error) {
	h.liveRestoreMu.Lock()
	defer h.liveRestoreMu.Unlock()
	if h.liveRestored {
		return true, nil
	}
	observations := objectValue(input.Get("observations"))
	if observations == nil {
		return false, nil
	}
	h.conversations.Observe(objectValue(observations.Get("conversation")))
	h.conversations.ObserveSummaries(objectValue(observations.Get("sessionSummaries")))
	if source := objectValue(observations.Get("source")); source != nil {
		if err := h.observeSource(source); err != nil {
			return false, err
		}
	}
	for _, value := range values(observations.Get("liveRuns")) {
		h.liveRuns.Restore(objectValue(value))
	}
	h.liveRestored = true
	return true, nil
}

func (h *Handler) liveViewRead(user string, q *j.Object) *j.Object {
	command := stringValue(q.Get("command"))
	if command == "inspection" {
		return h.liveInspection(user, q)
	}
	if command == "events" {
		result := []any{}
		for _, value := range h.activity.recent(user, 0) {
			event := objectValue(value)
			payload := objectValue(event.Get("event"))
			if payload.Get("runId") != q.Get("id") || payload.Get("userId") != user || event.Get("type") == "llm.token" {
				continue
			}
			stamp, _ := time.Parse(time.RFC3339Nano, stringValue(event.Get("ts")))
			result = append(result, j.New("id", event.Get("seq"), "runId", q.Get("id"), "eventType", event.Get("type"), "payload", payload, "createdAt", float64(stamp.UnixMilli())))
		}
		if q.Has("limit") {
			result = result[:min(len(result), max(0, int(contextNumber(q.Get("limit")))))]
		}
		return j.New("result", result)
	}
	if command == "lookup" {
		state, err := h.liveRuns.Lookup(user, stringValue(q.Get("sessionId")), stringValue(q.Get("id")))
		if err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
		if state != nil || q.Get("recent") != true || stringValue(q.Get("id")) != "" {
			return j.New("result", state)
		}
	}
	if command != "records" && command != "record" && command != "lookup" {
		return nil
	}
	if command == "record" {
		record, err := h.liveRuns.EphemeralRecord(user, stringValue(q.Get("id")))
		if err != nil {
			return j.New("error", err.Error(), "storage", true)
		}
		if record != nil {
			return j.New("result", record)
		}
	}
	directory := stringValue(q.Get("directory"))
	if directory == "" {
		directory = filepath.Join(h.root, "users", user, "chats")
	}
	fields := q.Copy().Merge(j.New("directory", directory, "userId", user))
	if command == "lookup" {
		fields.Set("limit", 1)
	}
	records, err := h.conversationRead(fields, "run-records")
	if err != nil {
		return j.New("error", err.Error(), "storage", true)
	}
	rows := values(records)
	if command == "records" {
		return j.New("result", rows)
	}
	if len(rows) == 0 {
		return j.New("result", nil)
	}
	if command == "record" {
		return j.New("result", rows[0])
	}
	state, err := h.liveRuns.Snapshot(user, stringValue(objectValue(rows[0]).Get("id")))
	if err != nil {
		return j.New("error", err.Error(), "storage", true)
	}
	return j.New("result", state)
}

func (h *Handler) activityCall(ctx context.Context, input *j.Object) *j.Object {
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return j.New("error", err.Error())
	}
	q := objectValue(input.Get("request"))
	switch q.Get("command") {
	case "subscribe":
		consumer, _ := ctx.Value(consumerKey{}).(string)
		sub := h.activity.subscribeInternal(user, consumer)
		return j.New("result", j.New("id", sub.id))
	case "ack":
		if sub := h.activity.subscription(user, stringValue(q.Get("id"))); sub != nil {
			h.activity.mu.Lock()
			sub.ack = max(sub.ack, min(sub.cursor, uint64(max(0, contextNumber(q.Get("seq"))))))
			select {
			case sub.wake <- struct{}{}:
			default:
			}
			h.activity.signal()
			h.activity.trim()
			h.activity.mu.Unlock()
		}
		return j.New("result", true)
	case "drain":
		if sub := h.activity.subscription(user, stringValue(q.Get("id"))); sub != nil {
			sub.beginDrain()
		}
		return j.New("result", true)
	case "unsubscribe":
		if sub := h.activity.subscription(user, stringValue(q.Get("id"))); sub != nil {
			sub.close()
		}
		return j.New("result", true)
	case "emit":
		for _, id := range values(q.Get("ack")) {
			h.forgetRunActivity(user, "emit:"+stringValue(id))
		}
		id := stringValue(input.Get("callId"))
		if id == "" {
			id = uuid()
		}
		return j.New("result", h.publishRunActivity(h.done, user, "emit:"+id, objectValue(q.Get("event")), q.Get("retain") != false))
	case "state":
		return j.New("result", h.activity.state())
	case "recent":
		return j.New("result", h.activity.recent(user, activityCursor(q.Get("since"))))
	}
	return j.New("error", "Unknown activity command")
}
