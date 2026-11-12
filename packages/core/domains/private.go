package domains

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"

	auth "github.com/aristath/go-auth"
	identity "github.com/aristath/go-identity"
	instructions "github.com/aristath/go-instructions"
	j "github.com/aristath/go-storage/jsonvalue"
	workspace "github.com/aristath/go-workspace-files"
)

func wireObject(value any) *j.Object {
	data, err := json.Marshal(value)
	if err != nil {
		return j.New("error", err.Error())
	}
	decoded, err := j.Decode(data)
	if err != nil {
		return j.New("error", err.Error())
	}
	object, ok := decoded.(*j.Object)
	if !ok {
		return j.New("error", "Invalid domain result")
	}
	return object
}

func (h *Handler) userID(raw string) (string, error) {
	if raw == "" {
		raw = h.defaultUser
	}
	return auth.RequireUserID(raw, "user id")
}

func (h *Handler) privateCall(input *j.Object) *j.Object { return h.privateCallContext(h.done, input) }
func (h *Handler) privateCallContext(ctx context.Context, input *j.Object) (reply *j.Object) {
	if numbers, ok := input.Get("numbers").([]any); ok {
		if _, err := j.DecodeSpecialNumbers(input, numbers); err != nil {
			return j.New("error", err.Error())
		}
	}
	if origin := objectValue(input.Get("toolInvocation")); origin != nil {
		return h.InvokeTool(ctx, stringValue(origin.Get("user")), stringValue(origin.Get("name")), nil, j.New("next", input))
	}
	return h.privateDomainCall(ctx, input)
}

// Native invocation resumes enter above; their internal application step uses
// this same domain dispatcher without recursively starting another invocation.
func (h *Handler) privateDomainCall(ctx context.Context, input *j.Object) (reply *j.Object) {
	if input.Get("domain") == "application-lifecycle" {
		if input.Get("command") != "drain" {
			return j.New("error", "Unknown lifecycle command")
		}
		return fileReply(true, h.Drain(ctx))
	}
	if input.Get("domain") == "media-processing-step" {
		return h.mediaProcessingStep(ctx, input)
	}
	if input.Get("domain") == "media-codec" {
		return h.mediaCodec(ctx, input)
	}
	if input.Get("domain") == "media-processing-cancel" {
		return h.cancelMediaProcessing(ctx, input)
	}
	if input.Get("domain") == "media-processing" {
		user, err := h.userID(stringValue(input.Get("user")))
		if err != nil {
			return mediaReply(nil, err)
		}
		q := h.mediaScope(user)
		q["callId"] = input.Get("callId")
		request := objectValue(input.Get("request"))
		for _, name := range []string{"op", "id", "ids", "frame", "includeAudio", "filename", "data", "options"} {
			if request.Has(name) {
				q[name] = plainMedia(request.Get(name))
			}
		}
		// This caller has already supplied its complete request. Disconnecting
		// its observer leaves the native receipt alive; cancellation has its own
		// control of that original frame.
		value, err := h.processMedia(context.WithoutCancel(ctx), user, q)
		return mediaReply(value, err).Merge(j.New("media", h.mediaCheckpoint()))
	}
	if input.Get("domain") == "memory-write" {
		return h.memoryWrite(ctx, input)
	}
	if input.Get("domain") == "soul-runtime" {
		return h.soulCall(ctx, input)
	}
	if input.Get("domain") == "playbook-application" {
		return h.playbookApplication(ctx, input)
	}
	if input.Get("domain") == "playbook-queue" {
		return h.playbookQueueCall(ctx, input)
	}
	if input.Get("domain") == "playbook-runtime-inventory" {
		return h.playbookInventoryCall(ctx, input)
	}
	if input.Get("domain") == "media" && containsString([]string{"cleanup-start", "cleanup-stop", "history-start", "history-stop"}, stringValue(objectValue(input.Get("request")).Get("op"))) {
		// Readiness and quiescence do not require opening application storage.
		// Their native supervisors retry useful work against its original guards.
		if err := h.observeMedia(input.Get("media")); err != nil {
			return mediaReply(nil, err)
		}
		switch objectValue(input.Get("request")).Get("op") {
		case "cleanup-start":
			h.startMediaCleanup()
		case "cleanup-stop":
			h.stopMediaCleanup()
		case "history-start":
			h.conversations.Observe(objectValue(input.Get("conversation")))
			h.startPlaybookCleanup()
		case "history-stop":
			h.stopPlaybookCleanup()
		}
		return j.New("result", nil, "media", h.mediaCheckpoint())
	}
	if input.Get("domain") == "playbook-execution" {
		return h.playbookExecution(ctx, input)
	}
	if input.Get("domain") == "playbook-stream" {
		return h.playbookStreamCall(input)
	}
	if input.Get("domain") == "chat-queue" {
		return h.chatQueueLifecycle(ctx, input)
	}
	if input.Get("domain") == "chat-execution" {
		return h.chatExecutionCall(ctx, input)
	}
	if input.Get("domain") == "chat-background" && input.Get("command") == "title" {
		return h.chatTitle(ctx, input)
	}
	if input.Get("domain") == "chat-background" {
		switch input.Get("command") {
		case "recall", "preview-context":
			return h.chatRecallLifecycle(ctx, input)
		}
	}
	if input.Get("domain") == "chat-background" {
		return h.compactionLifecycle(ctx, input)
	}
	if input.Get("domain") == "live-runs" {
		return h.liveRunCall(ctx, input)
	}
	if input.Get("domain") == "activity" {
		return h.activityCall(ctx, input)
	}
	if input.Get("domain") == "execution-host" {
		// Full releases drain these native owners while their execution and
		// publication listeners are still available. Core replacement only detaches.
		switch input.Get("command") {
		case "quiesce-background":
			h.StopHeartbeat()
			if err := h.stopAudio(ctx); err != nil {
				return fileReply(nil, err)
			}
			if err := h.stopChatRecall(ctx); err != nil {
				return fileReply(nil, err)
			}
			h.stopSoul(false)
			h.stopThinking(false)
			h.StopAutomations()
			h.stopCalendarSync()
			return j.New("result", true)
		case "resume-background":
			h.StartObservability()
			h.StartAudio()
			h.StartChatRecall()
			h.StartAutomations()
			h.StartCalendarSync()
			h.StartThinking()
			h.StartSoul()
			return j.New("result", true)
		}
		return h.executionCall(ctx, input)
	}

	if input.Get("domain") == "chat-context" && input.Get("op") == "word-counts" {
		return contextWordCounts(input)
	}
	if input.Get("domain") == "notification-runtime" {
		return h.notificationLifecycle(ctx, stringValue(input.Get("command")))
	}
	if input.Get("domain") == "tool-delivery" {
		return h.toolDeliveryWrite(ctx, input)
	}
	if input.Get("domain") == "result-recovery" {
		return h.toolFailureRecovery(ctx, input)
	}
	if input.Get("domain") == "media" && objectValue(input.Get("request")).Get("op") == "activity" {
		return j.New("result", j.New("active", h.mediaActive.Load()))
	}
	if input.Get("domain") == "conversations" {
		summaries, _ := input.Get("sessionSummaries").(*j.Object)
		h.conversations.ObserveSummaries(summaries)
		request, _ := input.Get("request").(*j.Object)
		checkpoint, _ := input.Get("checkpoint").(*j.Object)
		if request.Get("action") == "queue" && (request.Get("command") == "accept" || request.Get("command") == "steer") || request.Get("op") == "job" && request.Get("method") == "queueRetry" {
			h.executionAdmission.RLock()
			defer h.executionAdmission.RUnlock()
			if h.executionDraining.Load() {
				return j.New("error", "Chat admission is paused while accepted work drains", "status", 503)
			}
		}
		reply := h.conversations.Call(request, checkpoint)
		if request.Get("action") == "queue" && request.Get("command") == "accept" && !reply.Has("error") && !objectValue(reply.Get("value")).Has("error") {
			h.wakeChatQueue(stringValue(request.Get("directory")))
		}
		return reply
	}
	if input.Get("domain") == "tool-invoke" {
		toolContext := objectValue(input.Get("context")).Copy()
		for _, field := range []string{"callId", "invocationId", "now", "executionCwd", "executionTimeZone", "executionHost", "source", "conversation", "sessionSummaries", "directory", "notify", "public", "agenda", "media", "scope", "handle", "json", "next", "outcome", "permissionScope", "acknowledged", "prepareOnly", "dispatch"} {
			if input.Has(field) {
				toolContext.Set(field, input.Get(field))
			}
		}
		return h.InvokeTool(ctx, stringValue(input.Get("user")), stringValue(input.Get("op")), objectValue(input.Get("args")), toolContext)
	}
	if input.Get("domain") == "conversation-tool" {
		user, err := h.userID(stringValue(input.Get("user")))
		if err != nil {
			return fileReply(nil, err)
		}
		h.conversations.Observe(objectValue(input.Get("conversation")))
		h.conversations.ObserveSummaries(objectValue(input.Get("sessionSummaries")))
		h.conversations.BindHost(stringValue(input.Get("executionHost")))
		defer func() {
			reply.Set("conversation", h.conversations.Checkpoint())
			reply.Set("sessionSummaries", h.conversations.SummaryCheckpoint())
		}()
		return h.conversationTool(user, input)
	}
	if input.Get("domain") == "display-application" {
		user, err := h.userID(stringValue(input.Get("user")))
		if err != nil {
			return fileReply(nil, err)
		}
		return h.displayApplication(ctx, user, input)
	}
	if input.Get("domain") == "playbook-interpretation" {
		request := objectValue(input.Get("request")).Copy()
		request.Set("domain", "interpretation")
		if request.Get("op") == "hash" {
			if err := h.definitions.ObserveDefinitionSources(objectValue(input.Get("definitionSources"))); err != nil {
				return j.New("error", j.New("message", err.Error()))
			}
			request.Set("userPlaybookDir", filepath.Join(h.root, "playbooks"))
		}
		reply := h.definitions.Execute(request)
		if request.Get("op") == "hash" {
			reply.Set("definitionSources", wireObject(h.definitions.DefinitionSources()))
		}
		return reply
	}
	if input.Get("domain") == "playbook-definitions" {
		if err := h.definitions.ObserveDefinitionSources(objectValue(input.Get("definitionSources"))); err != nil {
			return j.New("error", j.New("message", err.Error()))
		}
		request := objectValue(input.Get("request")).Copy()
		request.Set("domain", "definitions")
		if request.Get("op") == "delete" || request.Get("op") == "deleteFile" {
			prepared := objectValue(input.Get("definitionPrepared"))
			step := h.definitions.DefinitionDeleteStep(request, prepared, input.Get("recovering") == true)
			checkpoint := wireObject(h.definitions.DefinitionSources())
			if plan := step.Get("prepared"); plan != nil {
				next := input.Copy()
				next.Set("definitionPrepared", plan)
				return j.New("next", next, "definitionSources", checkpoint)
			}
			if prepared != nil {
				if objectValue(step.Get("error")).Get("kind") == "storage" {
					next := input.Copy()
					next.Set("recovering", true)
					return j.New("next", next, "delay", 250, "definitionSources", checkpoint)
				}
				return j.New("result", step, "definitionSources", checkpoint)
			}
			step.Set("definitionSources", checkpoint)
			return step
		}
		reply := h.definitions.Execute(request)
		reply.Set("definitionSources", wireObject(h.definitions.DefinitionSources()))
		return reply
	}
	if input.Get("domain") == "tool-registry" {
		return h.toolRegistry(input)
	}
	if input.Get("domain") == "tool" {
		independent := false
		switch input.Get("op") {
		case "load_skill", "list_docs", "read_doc", "list_directory", "file-page":
			independent = true
		case "propose_identity_edit":
			independent = objectValue(input.Get("context")).Get("agentRunner") != true
		}
		if independent {
			// These operations do not read profile storage. An unrelated source
			// outage must not prevent documentation, directory or supplied-text work.
			user, err := h.userID(stringValue(input.Get("user")))
			if err != nil {
				return j.New("error", err.Error())
			}
			return h.tool(user, input)
		}
	}
	if input.Get("domain") == "instructions" && input.Get("op") == "sanitize-id" {
		return wireObject(h.instructions.Call(instructions.Request{Op: "sanitize-id", ID: stringValue(input.Get("id"))}))
	}
	if input.Get("domain") == "paths" {
		user, err := h.userID(stringValue(input.Get("user")))
		if err != nil {
			return j.New("error", err.Error())
		}
		q := input.Copy()
		q.Set("root", h.root)
		q.Set("workspace", filepath.Join(h.root, "users", user))
		q.Set("playbooks", filepath.Join(h.root, "playbooks"))
		if q.Get("home") == nil {
			q.Set("home", filepath.Dir(h.root))
		}
		if q.Get("op") == "expandToolArguments" {
			return h.toolArgumentPaths(q)
		}
		return workspace.Expand(q)
	}
	if input.Get("domain") == "workspace" && (input.Get("op") == "mime-type" || input.Get("op") == "clean-path") {
		q := workspace.Request{}
		if err := decode(input, &q); err != nil {
			return j.New("error", err.Error())
		}
		value, err := workspace.Run(q)
		return fileReply(value, err)
	}
	observed, _ := input.Get("source").(*j.Object)
	source, err := h.sourceRoot(observed)
	if err != nil {
		reply := j.New("error", err.Error(), "retryable", true)
		if containsString([]string{"audio-application", "voice-command", "voice-focus", "sound-catalog", "sound-media"}, stringValue(input.Get("domain"))) {
			reply.Set("next", input.Copy())
			reply.Set("delay", 250)
		}
		switch stringValue(input.Get("op")) {
		case "save-device", "save-editor", "set-subconscious", "save-user", "write-device", "publish", "mutate", "confirm", "write", "write-json", "prepare-write", "prepare", "scratchpad_write", "scratchpad_json_write", "write_file", "presence_write", "finish_identity_edit":
			reply.Set("next", input.Copy())
			reply.Set("delay", 250)
		}
		return reply
	}
	defer func() {
		identity := wireObject(source)
		reply.Set("source", identity)
		if input.Get("domain") == "agenda" || input.Get("domain") == "agenda-tool" || input.Get("domain") == "automation-tool" || input.Get("domain") == "tool" && strings.HasPrefix(stringValue(input.Get("op")), "automation_") {
			reply.Set("agenda", h.agendaCheckpoint())
		}
		if input.Get("domain") == "media" {
			reply.Set("media", h.mediaCheckpoint())
			if objectValue(input.Get("request")).Get("op") == "references" {
				reply.Set("conversation", h.conversations.Checkpoint())
			}
		}
		if input.Get("domain") == "chat-context" {
			reply.Set("conversation", h.conversations.Checkpoint())
			reply.Set("agenda", h.agendaCheckpoint())
			reply.Set("media", h.mediaCheckpoint())
		}
		if next, ok := reply.Get("next").(*j.Object); ok {
			next.Set("source", identity)
		}
	}()
	user, err := h.userID(stringValue(input.Get("user")))
	if err != nil {
		return j.New("error", err.Error())
	}
	switch stringValue(input.Get("domain")) {
	case "voice-focus":
		return h.voiceFocusApplication(ctx, input)
	case "voice-command":
		return h.voiceCommand(ctx, input)
	case "audio-application":
		return h.audioApplication(ctx, input)
	case "sound-catalog":
		return h.soundCatalogWrite(ctx, input)
	case "sound-media":
		return h.soundMediaWrite(ctx, input)
	case "audio-publication":
		return h.publishCapture(ctx, user, input)
	case "execution-settings", "terminal-workspace":
		loaded := h.privateSettings(user, j.New("op", "load"))
		if loaded.Has("error") {
			return loaded
		}
		q := j.New("op", "expandSettings", "value", loaded.Get("result"), "root", h.root, "home", filepath.Dir(h.root), "workspace", filepath.Join(h.root, "users", user), "playbooks", filepath.Join(h.root, "playbooks"))
		if input.Get("domain") == "terminal-workspace" {
			q.Set("op", "expandPath")
			q.Set("value", objectValue(loaded.Get("result")).Get("workspace"))
		}
		return workspace.Expand(q)
	case "chat-context":
		if err := h.observeMedia(input.Get("media")); err != nil {
			return fileReply(nil, err)
		}
		if err := h.observeAgenda(input.Get("agenda")); err != nil {
			return fileReply(nil, err)
		}
		h.conversations.Observe(objectValue(input.Get("conversation")))
		h.conversations.BindHost(stringValue(input.Get("executionHost")))
		return h.contextCall(ctx, user, input)
	case "automation-tool":
		return h.automationToolStep(ctx, user, input)
	case "media":
		return h.mediaCall(ctx, input)
	case "media-generation":
		return h.mediaGenerationCall(input)
	case "agenda-tool":
		return h.agendaToolCall(ctx, input)
	case "agenda":
		return h.agendaCall(ctx, input)
	case "calendar":
		return h.calendarCall(ctx, input)
	case "conversation-write":
		return h.conversationWrite(input)
	case "tool":
		return h.tool(user, input)
	case "settings":
		return h.privateSettings(user, input)
	case "scratchpad", "file-write":
		q, err := h.scratchpadRequest(user, input)
		if err != nil {
			return j.New("error", err.Error())
		}
		if q.Op == "write" {
			if _, ok := input.Get("content").(string); !ok {
				return j.New("error", "Scratchpad content must be a string")
			}
		}
		reply := h.workspace.ScratchpadStep(q, input.Get("recursive") == true)
		if plan := reply.Get("plan"); plan != nil {
			next := input.Copy()
			next.Set("before", plan)
			next.Del("recovering")
			reply.Del("plan")
			reply.Set("next", next)
		} else if reply.Get("retryable") == true {
			next := input.Copy()
			next.Set("recovering", true)
			reply.Set("next", next)
			reply.Set("delay", 250)
		}
		return reply
	case "presence":
		if input.Get("op") == "dates" {
			value, err := resolvePresenceDates(values(input.Get("dates")), objectValue(input.Get("known")))
			return fileReply(value, err)
		}
		q := input.Copy()
		q.Set("usersRoot", filepath.Join(h.root, "users"))
		q.Set("user", user)
		q.Set("defaultUser", h.defaultUser)
		if q.Get("op") == "write" && q.Get("guard") == nil {
			if text, ok := q.Get("text").(string); !ok || j.Trim(text) == "" {
				return j.New("error", "Presence text must not be empty.")
			}
			preparation := q.Copy()
			preparation.Set("op", "prepare-write")
			reply := identity.RunPresence(preparation)
			if reply.Get("error") == nil {
				next := input.Copy()
				next.Set("guard", reply.Get("result"))
				next.Del("recovering")
				reply.Set("result", nil)
				reply.Set("next", next)
			} else if reply.Get("retryable") == true {
				reply.Set("next", input.Copy())
				reply.Set("delay", 250)
			}
			return reply
		}
		reply := identity.RunPresence(q)
		if reply.Get("retryable") == true {
			next := input.Copy()
			next.Set("recovering", true)
			reply.Set("next", next)
			reply.Set("delay", 250)
		}
		return reply
	case "workspace":
		q := workspace.Request{}
		if err := decode(input, &q); err != nil {
			return j.New("error", err.Error())
		}
		q.Root, q.UserID = h.root, user
		switch q.Op {
		case "inspect":
			value, err := workspace.Run(q)
			return fileReply(value, err)
		}
	case "instructions":
		q := instructions.Request{CoreRoot: filepath.Join(h.appRoot, "data"), OverlayRoot: h.root}
		if err := decode(input, &q); err != nil {
			return j.New("error", err.Error())
		}
		q.CoreRoot, q.OverlayRoot = filepath.Join(h.appRoot, "data"), h.root
		switch q.Op {
		case "list-agents", "resolve-agent":
			return h.agentApplication(q)
		case "load-skill", "list-skills":
			return wireObject(h.instructions.Call(q))
		}
	case "identity":
		q, err := h.identityInput(user, input)
		if err != nil {
			return j.New("error", err.Error())
		}
		switch q.Op {
		case "owner", "directory", "next", "read", "list", "get", "load", "snapshot", "access":
			return identityWire(identity.Run(q))
		case "mutate", "publish":
			if len(q.Plans) == 0 && q.Action != "seed" && q.Action != "save" && q.Action != "save-definition" {
				return j.New("error", "Unknown identity mutation")
			}
			reply := identityWire(h.identity.Step(q))
			if plan := reply.Get("plan"); plan != nil {
				next := input.Copy()
				next.Set("op", "publish")
				next.Set("plan", plan)
				next.Del("recovering")
				reply.Del("plan")
				reply.Set("next", next)
			} else if reply.Get("retryable") == true {
				next := input.Copy()
				next.Set("recovering", true)
				reply.Set("next", next)
				reply.Set("delay", 250)
			}
			return reply
		}
	}
	return j.New("error", "Unknown domain operation")
}

func (h *Handler) identityInput(user string, input *j.Object) (identity.Request, error) {
	q := h.identityRequest(user)
	err := decode(input, &q)
	q.UsersRoot, q.User, q.DefaultUser = filepath.Join(h.root, "users"), user, h.defaultUser
	q.SeedPath = filepath.Join(h.appRoot, "data/soul-seed.md")
	return q, err
}

func (h *Handler) scratchpadRequest(user string, input *j.Object) (workspace.Request, error) {
	q := workspace.Request{}
	if err := decode(input, &q); err != nil {
		return q, err
	}
	for key, field := range map[string]*string{"path": &q.Path, "content": &q.Content} {
		if value, ok := input.Get(key).(string); ok {
			*field = value
		}
	}
	q.Root = filepath.Join(h.root, "scratchpad", user)
	if root, ok := input.Get("root").(string); ok && root != "" {
		// Explicit roots are used by existing operator/test callers; this
		// endpoint is available only on the authenticated owner transport.
		q.Root = root
	}
	if call := stringValue(input.Get("callId")); call != "" {
		q.Invocation = call
	}
	if q.Domain == "file-write" {
		q.Authorize = h.fileAccess(user, stringValue(input.Get("profile")), true)
	}
	return q, nil
}

func (h *Handler) privateSettings(user string, input *j.Object) *j.Object {
	q, err := h.settingInput(user, input)
	if err != nil {
		return j.New("error", err.Error())
	}
	if observation, ok := input.Get("observation").(*j.Object); ok {
		h.settings.Observe(observation)
	}
	mutating := false
	switch stringValue(q.Get("op")) {
	case "save-device", "save-editor", "set-subconscious", "save-user", "write-device", "publish", "confirm":
		mutating = true
	case "validate-device", "validate-user", "load-device", "load-user", "load", "read-device":
	default:
		return j.New("error", "Unknown settings operation")
	}
	var reply *j.Object
	if mutating {
		reply = h.settings.Step(q)
	} else {
		reply = h.settings.Call(q)
	}
	if plan := reply.Get("plan"); plan != nil && reply.Get("error") == nil {
		reply.Del("plan")
		reply.Set("next", j.New("domain", "settings", "user", user, "callId", input.Get("callId"), "op", "publish", "plan", plan))
	} else if q.Get("op") == "publish" && reply.Get("error") != nil && reply.Get("retryable") == true && reply.Get("published") != true {
		reply.Set("next", input.Copy())
		reply.Set("delay", 250)
	}
	if q.Get("op") == "publish" && (reply.Get("error") == nil || reply.Get("published") == true) {
		h.wakeThinking()
	}
	if input.Get("public") == true && q.Get("op") == "publish" && (reply.Get("error") == nil || reply.Get("published") == true) {
		action, args := "settingsDeviceApplied", reply.Get("result")
		if input.Get("apply") == "user" {
			action, args = "settingsUserApplied", j.New("force", input.Get("force"), "acceptedAt", input.Get("acceptedAt"))
		}
		if _, err := h.callback(context.Background(), action, user, args); err != nil {
			reply.Set("error", err.Error())
			reply.Set("next", input.Copy())
			reply.Set("delay", 250)
		}
	}
	reply.Set("observation", h.settings.Checkpoint())
	return reply
}
