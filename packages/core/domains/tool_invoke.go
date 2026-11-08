package domains

import (
	"context"
	"crypto/rand"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// InvokeTool is the application boundary used by the execution host. Context
// contains runtime data, not model arguments or callbacks. The host retains
// next verbatim under its existing callId; next.effect asks that same host to
// execute a physical callback. An accepted outcome is {result,error,code,errno}
// in context.outcome. This method owns no scheduler, handle registry or leases.
func (h *Handler) InvokeTool(ctx context.Context, user, name string, args, toolContext *j.Object) *j.Object {
	user, err := h.userID(user)
	if err != nil {
		return fileReply(nil, err)
	}
	q := objectValue(toolContext.Get("next"))
	if id := stringValue(toolContext.Get("callId")); q == nil && id != "" && h.effect != nil {
		// Read the existing live-host receipt by its original identity. Do not
		// start a replacement action when its accepted outcome is unavailable.
		observed, err := h.callback(context.WithoutCancel(ctx), "domainObservations", user, j.New("lookupCall", id))
		if err != nil {
			return j.New("error", err.Error(), "retryable", true, "code", "TOOL_RECOVERY_UNAVAILABLE")
		}
		for _, value := range values(objectValue(observed).Get("active")) {
			pending := objectValue(value)
			if pending.Get("callId") == id && pending.Get("toolInvocation") != nil {
				q = pending
				break
			}
		}
	}
	if q != nil {
		origin := objectValue(q.Get("toolInvocation"))
		if origin.Get("user") != user || origin.Get("name") != name {
			return j.New("error", "Tool continuation belongs to its original invocation")
		}
		if id := toolContext.Get("callId"); id != nil && id != q.Get("callId") {
			return j.New("error", "Tool continuation belongs to its original invocation")
		}
		q = j.Clone(q).(*j.Object)
		if q.Get("stage") == "invocation-prepare" {
			if err := ctx.Err(); err != nil {
				return h.retainToolReply(ctx, q, fileReply(nil, err))
			}
			frozen := objectValue(q.Get("context")).Copy()
			frozen.Set("callId", q.Get("callId"))
			return h.beginToolInvocation(ctx, user, name, objectValue(q.Get("args")), frozen)
		}
		if q.Get("stage") == "registered" {
			if toolContext.Get("acknowledged") == true {
				if err := h.forgetToolInvocation(context.WithoutCancel(ctx), user, stringValue(q.Get("callId"))); err != nil {
					return h.retainToolReply(ctx, q, j.New("error", err.Error(), "next", q, "delay", 250))
				}
				return j.New("acknowledged", true)
			}
			if toolContext.Get("dispatch") != true || toolContext.Get("prepareOnly") == true {
				// Recovery cannot grant admission to a queued tool. Only the
				// existing execution host can release this held context.
				return h.retainToolReply(ctx, q, j.New("next", q, "delay", 250))
			}
			frozen := objectValue(q.Get("context")).Copy()
			frozen.Set("callId", q.Get("callId"))
			if scope := objectValue(frozen.Get("permissionScope")); scope != nil {
				current := h.setting(user, "load", nil)
				q.Set("observation", h.settings.Checkpoint())
				if current.Get("error") != nil {
					return h.retainToolReply(ctx, q, current.Copy().Merge(j.New("next", q, "delay", 250)))
				}
				frozen.Set("permissionScope", scope.Copy().Merge(j.New("settings", current.Get("result"))))
			}
			reply := h.beginToolInvocation(ctx, user, name, objectValue(q.Get("args")), frozen)
			if reply.Get("retryable") == true && reply.Get("next") == nil {
				reply.Set("next", q)
				reply.Set("delay", 250)
				return h.retainToolReply(ctx, q, reply)
			}
			return reply
		}
		if completed := objectValue(q.Get("completed")); completed != nil {
			if toolContext.Get("acknowledged") == true {
				if err := h.forgetToolInvocation(context.WithoutCancel(ctx), user, stringValue(q.Get("callId"))); err != nil {
					return h.retainToolReply(ctx, q, j.New("error", err.Error(), "next", q, "delay", 250))
				}
				return completed.Copy().Merge(j.New("acknowledged", true))
			}
			return h.retainToolReply(ctx, q, completed.Copy())
		}
		if toolContext.Get("acknowledged") == true {
			return j.New("error", "Tool outcome is not ready for acknowledgement", "retryable", true)
		}
		if effect := objectValue(q.Get("effect")); effect != nil {
			outcome := objectValue(toolContext.Get("outcome"))
			if outcome == nil {
				return h.retainToolReply(ctx, q, j.New("next", q, "delay", 250))
			}
			// An outcome may still need native formatting or local publication.
			// Keep cancellation visible to later effects, but finish retaining it.
			q.Set("settling", true)
			index, _ := j.Number(q.Get("effectIndex")).(float64)
			q.Set("effectIndex", index+1)
			if strings.HasPrefix(stringValue(effect.Get("kind")), "mcp-") {
				return h.mcpEffectOutcome(ctx, q, effect, outcome)
			}
			if q.Has("speechNext") {
				return h.speechEffectOutcome(ctx, q, effect, outcome)
			}
			if effect.Get("kind") == "display-request" || effect.Get("kind") == "speech-prepare" || effect.Get("kind") == "display-speech" {
				return h.displayEffectOutcome(ctx, q, effect, outcome)
			}
			if effect.Get("kind") == "media-process" || effect.Get("kind") == "media-preset-update" {
				return h.assetEffectOutcome(ctx, q, effect, outcome)
			}
			if effect.Get("kind") == "playbook-run" || effect.Get("kind") == "playbook-read" {
				return h.playbookEffectOutcome(ctx, q, outcome)
			}
			if effect.Get("kind") == "audio-request" || effect.Get("kind") == "audio-capture" {
				return h.audioEffectOutcome(ctx, q, outcome)
			}
			if effect.Get("kind") == "json-error" && q.Get("stage") == "json-error" {
				if outcome.Get("error") != nil {
					return h.retainToolReply(ctx, q, outcome.Copy())
				}
				message := stringValue(outcome.Get("result"))
				if message == "" {
					message = "Invalid JSON"
				}
				return h.retainToolReply(ctx, q, j.New("error", message, "name", "SyntaxError"))
			}
			if effect.Get("kind") == "presence-dates" {
				if outcome.Get("error") != nil {
					return h.retainToolReply(ctx, q, outcome.Copy())
				}
				objectValue(q.Get("pending")).Set("dates", outcome.Get("result"))
				q.Del("effect")
				q.Del("stage")
				return h.retainToolReply(ctx, q, h.privateDomainCall(context.WithoutCancel(ctx), q))
			}
			if effect.Get("kind") == "subconscious-completion" {
				return h.retainToolReply(ctx, q, subconsciousToolResult(outcome))
			}
			if effect.Get("kind") == "playbook-agent" || effect.Get("kind") == "agent" && q.Get("playbookAgentMagi") == true {
				if outcome.Get("error") != nil {
					return h.retainToolReply(ctx, q, outcome.Copy())
				}
				q.Set("stage", "playbook-agent-result")
				q.Set("providerResult", outcome.Get("result"))
				q.Del("effect")
				return h.retainToolReply(ctx, q, j.New("next", q))
			}
			if outcome.Get("error") != nil {
				return h.retainToolReply(ctx, q, outcome.Copy())
			}
			if effect.Get("kind") == "shell" || effect.Get("kind") == "url-summarizer" {
				q.Set("stage", stringValue(effect.Get("kind"))+"-result")
				q.Set("providerResult", outcome.Get("result"))
				q.Del("effect")
				return h.retainToolReply(ctx, q, j.New("next", q))
			}
			if effect.Get("kind") == "tool-playbook" {
				return h.retainToolReply(ctx, q, mediaPlaybookResult(objectValue(outcome.Get("result"))))
			}
			if effect.Get("kind") == "model-completion" {
				return h.retainToolReply(ctx, q, isolatedToolResult(outcome))
			}
			if effect.Get("kind") == "lighting" {
				return h.retainToolReply(ctx, q, h.finishLightingTool(q, outcome))
			}
			if effect.Get("kind") == "sound" {
				return h.retainToolReply(ctx, q, soundToolResult(q, outcome))
			}
			if effect.Get("kind") == "workflow" {
				return h.retainToolReply(ctx, q, outcome.Copy())
			}
			if err := ctx.Err(); err != nil {
				// Retain a completed provider's output, but do not start an
				// unaccepted tool mutation after cancellation of that callback.
				return h.retainToolReply(ctx, q, j.New("error", context.Cause(ctx).Error(), "code", "ABORT_ERR", "result", outcome.Get("result")))
			}
			switch effect.Get("kind") {
			case "playbook-cwd":
				q.Set("resolved", append(values(q.Get("resolved")), outcome.Get("result")))
			case "agent":
				if name != "propose_identity_edit" {
					return j.New("error", "Unknown tool effect continuation")
				}
				objectValue(q.Get("args")).Set("verdict", outcome.Get("result"))
			default:
				return j.New("error", "Unknown tool effect continuation")
			}
			q.Del("effect")
		}
		if q.Get("stage") == "mcp-ready" || q.Get("stage") == "mcp-result" || q.Get("stage") == "mcp-error" {
			return h.mcpToolStep(ctx, q)
		}
		if q.Get("stage") == "tool-playbook-prepare" {
			return h.beginMediaPlaybookTool(ctx, q)
		}
		if q.Get("stage") == "playbook-agent-prepare" {
			return h.beginPlaybookAgent(ctx, q)
		}
		if q.Get("stage") == "playbook-agent-result" {
			return h.finishPlaybookAgent(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "playbook-tool-") {
			return h.playbookToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "audio-") {
			return h.audioToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "speech-") {
			return h.speechToolStep(ctx, q)
		}
		if q.Get("stage") == "url-summarizer-prepare" {
			return h.beginURLTool(ctx, q)
		}
		if q.Get("stage") == "shell-result" || q.Get("stage") == "url-summarizer-result" {
			return h.finishRequestTool(ctx, q)
		}
		if q.Get("stage") == "subconscious-prepare" {
			return h.beginSubconsciousTool(ctx, q)
		}
		if q.Get("stage") == "isolated-ready" {
			return h.readyIsolatedTool(ctx, q)
		}
		if q.Get("stage") == "isolated-prepare" {
			return h.beginIsolatedTool(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "display-") {
			return h.displayToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "thought-") {
			return h.thoughtToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "job-control") {
			return h.jobToolStep(ctx, q)
		}
		if q.Get("stage") == "result-reader" {
			return h.resultReaderStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "asset-") {
			return h.assetToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "notification-") {
			return h.notificationToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "topic-") {
			return h.topicToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "follow-up-") {
			return h.followUpToolStep(ctx, q)
		}
		if strings.HasPrefix(stringValue(q.Get("stage")), "rest-") {
			return h.restToolStep(ctx, q)
		}
		if q.Get("stage") == "paths" {
			return h.prepareInvocationPaths(ctx, q)
		}
		// Once prepared or accepted, local publication must finish even if its
		// initiating request disconnects or the execution host starts draining.
		return h.retainToolReply(ctx, q, h.privateDomainCall(context.WithoutCancel(ctx), q))
	}
	if toolContext.Get("acknowledged") == true {
		// A lost acknowledgement reply cannot turn settlement into another
		// tool invocation after the existing receipt has already been retired.
		if err := h.forgetToolInvocation(context.WithoutCancel(ctx), user, stringValue(toolContext.Get("callId"))); err != nil {
			return j.New("error", err.Error(), "retryable", true)
		}
		return j.New("acknowledged", true)
	}
	if err := ctx.Err(); err != nil {
		return fileReply(nil, err)
	}
	if toolContext.Get("prepareOnly") == true {
		q := toolInvocationFrame(user, name, args, toolContext)
		return h.retainToolReply(ctx, q, j.New("next", q))
	}
	return h.beginToolInvocation(ctx, user, name, args, toolContext)
}

func toolInvocationFrame(user, name string, args, toolContext *j.Object) *j.Object {
	id := toolContext.Get("callId")
	if id == nil {
		id = rand.Text()
	}
	return j.New("domain", "tool-invoke", "op", name, "user", user, "callId", id, "toolInvocation", j.New("user", user, "name", name), "stage", "registered", "args", j.Clone(args), "context", j.Clone(toolContext.Without("next", "outcome", "prepareOnly", "dispatch", "acknowledged")))
}

func (h *Handler) beginToolInvocation(ctx context.Context, user, name string, args, toolContext *j.Object) *j.Object {
	if err := ctx.Err(); err != nil {
		return fileReply(nil, err)
	}
	directory := stringValue(toolContext.Get("directory"))
	if directory == "" {
		directory = filepath.Join(h.root, "users", user, "chats")
	}
	h.conversations.Observe(objectValue(toolContext.Get("conversation")))
	h.conversations.ObserveSummaries(objectValue(toolContext.Get("sessionSummaries")))
	h.conversations.BindHost(stringValue(toolContext.Get("executionHost")))
	scope := objectValue(toolContext.Get("permissionScope"))
	if scope == nil && conversations.IsInnerProfile(stringValue(toolContext.Get("profile"))) {
		settings := h.setting(user, "load", nil)
		if settings.Get("error") != nil {
			pending := toolInvocationFrame(user, name, args, toolContext)
			pending.Set("stage", "invocation-prepare")
			pending.Set("observation", h.settings.Checkpoint())
			return h.retainToolReply(ctx, pending, settings.Copy().Merge(j.New("next", pending, "delay", 250, "storage", true, "retryable", true)))
		}
		scope = j.New("profile", toolContext.Get("profile"), "sessionId", toolContext.Get("sessionId"), "settings", settings.Get("result"))
	}
	if scope != nil {
		if failure := h.authorizeNativeTool(j.New("directory", directory, "userId", user, "scope", scope, "name", name)); failure != nil {
			return failure
		}
	}
	selected, err := selectedMCP(toolContext, name)
	if err != nil {
		return fileReply(nil, err)
	}
	var prepared *j.Object
	if strings.HasPrefix(name, "mcp__") {
		schema := objectValue(objectValue(selected.Get("definition")).Get("function")).Get("parameters")
		prepared = j.New("result", normalizeToolArguments(args, schema), "registered", true)
	} else {
		prepared = h.toolRegistry(j.New("op", "prepare", "user", user, "name", name, "args", args, "context", toolContext, "source", toolContext.Get("source")))
	}
	if prepared.Get("error") != nil {
		if prepared.Get("retryable") == true || prepared.Get("errno") != nil {
			pending := toolInvocationFrame(user, name, args, toolContext)
			pending.Set("stage", "invocation-prepare")
			return h.retainToolReply(ctx, pending, prepared.Copy().Merge(j.New("next", pending, "delay", 250, "storage", true, "retryable", true)))
		}
		return prepared
	}
	if prepared.Get("registered") != true {
		return j.New("result", nil)
	}
	contextData := toolContext.Without("next", "outcome", "conversation", "sessionSummaries", "source", "agenda", "media", "permissionScope")
	if selected != nil {
		contextData.Set("selectedMcp", selected)
	}
	q := j.New("domain", "tool", "op", name, "user", user, "args", prepared.Get("result"), "context", contextData, "directory", directory, "toolInvocation", j.New("user", user, "name", name))
	for _, field := range []string{"callId", "invocationId", "now", "executionCwd", "executionTimeZone", "executionHost", "source", "conversation", "sessionSummaries", "notify", "public", "agenda", "media", "scope", "handle", "json"} {
		if toolContext.Has(field) {
			q.Set(field, toolContext.Get(field))
		}
	}
	if q.Get("callId") == nil {
		q.Set("callId", rand.Text())
	}
	if q.Get("now") == nil {
		q.Set("now", float64(time.Now().UnixMilli()))
	}
	if q.Get("executionTimeZone") == nil {
		q.Set("executionTimeZone", time.Local.String())
	}
	if name == "scratchpad_json_write" && !q.Has("json") {
		value := "undefined"
		if args.Has("value") {
			value = string(j.Encode(args.Get("value")))
		}
		q.Set("json", value)
	}
	q.Set("explicitDirectory", toolContext.Has("directory"))
	q.Set("permissionScope", scope)
	if strings.HasPrefix(name, "mcp__") {
		effect := j.New("kind", "mcp-connect", "name", name)
		if selected != nil {
			effect.Set("selectedMcp", selected)
		}
		q.Set("effect", effect)
		return h.retainMCP(ctx, q, nil)
	}
	q.Set("stage", "paths")
	return h.prepareInvocationPaths(ctx, q)
}

func (h *Handler) startToolCallback(ctx context.Context, q *j.Object) *j.Object {
	name := stringValue(objectValue(q.Get("toolInvocation")).Get("name"))
	switch name {
	case "inner_thought_start", "inner_thought_return", "inner_thought_source", "inner_thought_terminate", "inner_thought_sessions":
		return h.beginThoughtTool(ctx, q)
	case "tool_job_status", "tool_job_wait", "tool_job_cancel":
		return h.beginJobTool(ctx, q)
	case "read_tool_result", "loop_results":
		return h.beginResultReader(ctx, q)
	case "notify_user":
		return h.beginNotificationTool(ctx, q)
	case "subconscious_topics":
		return h.beginTopicTool(ctx, q)
	case "chat_follow_up":
		return h.beginFollowUpTool(ctx, q)
	case "autonomy_rest":
		return h.beginRestTool(ctx, q)
	case "display_status", "display_set", "display_attention":
		return h.beginDisplayTool(ctx, q)
	case "run_shell":
		return h.beginShellTool(ctx, q)
	case "read_url":
		return h.beginURLTool(ctx, q)
	case "sound_catalog", "play_sfx", "stop_sfx":
		return h.beginSoundTool(ctx, q)
	case "automation_add", "automation_change", "automation_archive", "automation_query", "automation_history":
		q.Set("domain", "automation-tool")
	case "foreach", "repeat", "consult_magi", "spawn_clara_agent":
		if name == "spawn_clara_agent" && objectValue(q.Get("context")).Get("agentRunner") != true {
			text, err := h.llmString("tool_results.contextual.agent_unavailable", nil)
			return h.retainToolReply(ctx, q, fileReply(j.New("ok", false, "text", text), err))
		}
		if name == "spawn_clara_agent" && objectValue(objectValue(q.Get("context")).Get("agentRuntime")) != nil {
			return h.beginPlaybookAgent(ctx, q)
		}
		q.Set("effect", j.New("kind", "workflow", "name", name, "args", q.Get("args"), "context", q.Get("context")))
		return h.retainToolReply(ctx, q, j.New("next", q))
	case "view_image", "attach_image", "media_stitch_videos", "media_extract_frames", "media_update", "save_media":
		return h.beginAssetTool(ctx, q)
	case "generate_image", "edit_image", "generate_video":
		return h.beginMediaPlaybookTool(ctx, q)
	case "list_playbooks", "run_playbook", "read_playbook_run":
		return h.beginPlaybookTool(ctx, q)
	case "speech_inputs", "transcribe_audio", "listen_to_speech":
		return h.beginAudioTool(ctx, q)
	case "speech_voices", "generate_speech", "create_speech_clone_prompt":
		return h.beginSpeechTool(ctx, q)
	case "select_identity_references":
		return h.beginSubconsciousTool(ctx, q)
	case "spawn_agent":
		return h.beginIsolatedTool(ctx, q)
	case "control_lighting", "led_status", "led_set", "led_animations", "led_animation_save", "led_animation_play", "led_stop":
		return h.beginLightingTool(ctx, q)
	case "next_chat_message", "read_chat_messages", "search_previous_chats", "conversation_memory_read", "conversation_memory_write", "chat_read_file", "chat_write_file", "chat_list_files", "chat_search_files", "create_chat":
		q.Set("domain", "conversation-tool")
	case "media_list", "media_get", "get_available_assets_tags", "view_video", "read_file", "write_file", "list_directory", "list_docs", "read_doc", "scratchpad_read", "scratchpad_write", "scratchpad_list", "scratchpad_json_read", "scratchpad_json_write", "presence_read", "presence_write", "read_identity", "load_skill":
	case "propose_identity_edit":
		prepared := h.privateDomainCall(ctx, q)
		if prepared.Get("error") != nil {
			return h.retainToolReply(ctx, q, prepared)
		}
		review := objectValue(prepared.Get("result"))
		if review.Has("result") {
			return h.retainToolReply(ctx, q, j.New("result", review.Get("result")))
		}
		q.Set("op", "finish_identity_edit")
		q.Set("args", j.New("review", review.Get("review")))
		q.Set("effect", j.New("kind", "agent", "prompt", review.Get("prompt"), "options", j.New("agent", "magi")))
		return h.retainToolReply(ctx, q, j.New("next", q))
	case "event_item_add", "event_item_change", "event_item_remove", "event_item_show", "event_query", "todo_add", "todo_change", "todo_complete", "todo_remove", "todo_show", "todo_query":
		q.Set("domain", "agenda-tool")
		if q.Get("explicitDirectory") != true {
			q.Del("directory")
		}
	default:
		if strings.HasPrefix(name, "cooking_") {
			return h.retainToolReply(ctx, q, h.cookingTool(ctx, cookingRequest{Operation: strings.TrimPrefix(name, "cooking_"), Args: j.Encode(q.Get("args"))}))
		}
		return j.New("error", fmt.Sprintf("Native tool callback is not implemented: %s", name))
	}
	return h.retainToolReply(ctx, q, h.privateDomainCall(ctx, q))
}

func (h *Handler) prepareInvocationPaths(ctx context.Context, q *j.Object) *j.Object {
	name := stringValue(objectValue(q.Get("toolInvocation")).Get("name"))
	user := stringValue(objectValue(q.Get("toolInvocation")).Get("user"))
	data := objectValue(q.Get("context"))
	preparedArgs := q.Get("args")
	if data.Get("pathsPrepared") != true {
		paths := h.privateDomainCall(ctx, j.New("domain", "paths", "op", "expandToolArguments", "tool", name, "value", q.Get("args"), "user", user, "context", data, "home", data.Get("home"), "resolver", data.Get("cwdResolver") == true, "resolved", q.Get("resolved"), "verbatimInputs", q.Get("verbatimInputs"), "source", q.Get("source")))
		for _, field := range []string{"source", "verbatimInputs"} {
			if paths.Has(field) {
				q.Set(field, paths.Get(field))
			}
		}
		if paths.Get("error") != nil {
			if paths.Get("storage") == true || paths.Get("retryable") == true {
				paths.Merge(j.New("next", q, "delay", 250))
			}
			return h.retainToolReply(ctx, q, paths)
		}
		if paths.Has("cwd") {
			q.Set("effect", j.New("kind", "playbook-cwd", "playbookId", paths.Get("cwd")))
			return h.retainToolReply(ctx, q, j.New("next", q))
		}
		preparedArgs = paths.Get("result")
	}
	if objectValue(q.Get("permissionScope")) != nil && len(values(q.Get("resolved"))) > 0 {
		if failure := h.reauthorizeToolInvocation(q); failure != nil {
			if failure.Get("retryable") == true {
				failure.Set("next", q)
				failure.Set("delay", 250)
			}
			return h.retainToolReply(ctx, q, failure)
		}
	}
	q.Set("args", preparedArgs)
	q.Del("stage")
	q.Del("resolved")
	q.Del("verbatimInputs")
	if name != "spawn_agent" && !(name == "spawn_clara_agent" && objectValue(data.Get("agentRuntime")) != nil) {
		q.Del("permissionScope")
	}
	return h.startToolCallback(ctx, q)
}

// Reuse the execution host's existing active receipt until canonical job-result
// settlement is acknowledged. Keeping completed data requires no file, writer,
// provider handle or new result ledger.
func (h *Handler) retainToolReply(ctx context.Context, input, reply *j.Object) *j.Object {
	if syntax, ok := reply.Get("syntax").(string); ok {
		// Retain the actual failed read before asking the remaining JS host for
		// its diagnostic. Repair or replacement must not read different bytes.
		next := input.Copy().Merge(j.New("stage", "json-error", "settling", true, "effect", j.New("kind", "json-error", "text", syntax)))
		reply = reply.Without("syntax", "error", "result").Merge(j.New("next", next))
	}
	if codec := objectValue(reply.Get("codec")); codec != nil && reply.Get("dates") != nil {
		next := input.Copy().Merge(j.New("stage", "presence-dates", "pending", codec, "effect", j.New("kind", "presence-dates", "dates", reply.Get("dates"), "known", codec.Get("dates"))))
		reply = reply.Without("codec", "dates", "error", "result").Merge(j.New("next", next))
	}
	if reply.Get("json") == true || reply.Get("codec") != nil {
		return reply
	}
	observedFields := []string{"source", "observation", "agenda", "media", "conversation", "sessionSummaries", "definitionSources"}
	next := objectValue(reply.Get("next"))
	if next == nil {
		next = j.New("domain", "tool-invoke", "op", objectValue(input.Get("toolInvocation")).Get("name"), "user", objectValue(input.Get("toolInvocation")).Get("user"), "callId", input.Get("callId"), "toolInvocation", input.Get("toolInvocation"), "completed", reply.Without(append(observedFields, "delay", "numbers")...))
	}
	if next.Get("completed") != nil {
		// Completed replay touches no store. Embedding owner checkpoints here
		// would recursively retain earlier job outcomes inside later outcomes.
		next = next.Without(observedFields...)
	} else {
		next.Set("conversation", h.conversations.Checkpoint())
		next.Set("sessionSummaries", h.conversations.SummaryCheckpoint())
		for _, field := range observedFields[:4] {
			if reply.Has(field) {
				next.Set(field, reply.Get(field))
			} else if input.Has(field) {
				next.Set(field, input.Get(field))
			}
		}
	}
	// Definition guards are mirrored globally, never nested in live frames.
	next = next.Without("definitionSources")
	publicationJob := input.Get("publicationJobId")
	if publicationJob == nil {
		publicationJob = objectValue(input.Get("context")).Get("publicationJobId")
	}
	if publicationJob != nil {
		next.Set("publicationJobId", publicationJob)
	}
	if input.Get("settling") == true {
		next.Set("settling", true)
	}
	if input.Has("effectIndex") {
		next.Set("effectIndex", input.Get("effectIndex"))
	}
	for _, field := range []string{"playbookAgent", "playbookAction"} {
		// Selected connections and immediate child receipts stay with the same
		// invocation through final formatting and canonical job publication.
		if input.Has(field) {
			next.Set(field, input.Get(field))
		}
	}
	observations := j.New()
	if input.Get("completed") == nil {
		// Mirror updated guards globally without nesting them in completed
		// job outcomes. A replay has no new owner observations to publish.
		for _, field := range observedFields {
			if reply.Has(field) {
				observations.Set(field, reply.Get(field))
			}
		}
		// Native jobs can learn copied sources without a frontend registry read.
		// Retain that owner's current guards before acknowledging their result.
		definitions := h.definitions.DefinitionSources()
		if len(definitions.Roots) > 0 {
			observations.Set("definitionSources", wireObject(definitions))
		}
		for _, field := range []string{"source", "observation"} {
			if !observations.Has(field) && input.Has(field) {
				observations.Set(field, input.Get(field))
			}
		}
	}
	reply.Del("receiptPending")
	if err := h.rememberPublicWrite(context.WithoutCancel(ctx), stringValue(objectValue(input.Get("toolInvocation")).Get("user")), next.Copy(), observations); err != nil {
		reply.Set("error", err.Error())
		reply.Set("receiptPending", true)
		reply.Set("delay", 250)
	}
	reply.Set("next", next)
	if next.Get("completed") != nil && !reply.Has("delay") {
		reply.Set("delay", 250)
	}
	for _, field := range observedFields {
		reply.Del(field)
	}
	return reply
}

// Keep the native source classification before conversationFailure formats its
// public message. Permission denials are final; unavailable authorization rows
// must remain repairable and cannot become a completed tool error.
func (h *Handler) authorizeNativeTool(fields *j.Object) *j.Object {
	reply := h.conversations.Call(j.New("op", "autonomy", "action", "tool-policy", "command", "authorize").Merge(fields), nil)
	if reply.Get("error") != nil {
		return j.New("error", reply.Get("error"))
	}
	transition := objectValue(reply.Get("value"))
	err := conversationFailure(transition)
	if err == nil {
		return nil
	}
	failure := fileReply(nil, err)
	if transition.Get("storage") == true || stringValue(transition.Get("historyError")) != "" {
		failure.Set("storage", true)
		failure.Set("retryable", true)
		for _, field := range []string{"historyError", "errno"} {
			if transition.Has(field) {
				failure.Set(field, transition.Get(field))
			}
		}
	}
	return failure
}

// Recheck the original capability after an awaited preparation. This reads the
// same settings/conversation owners and leaves continuation policy to its caller.
func (h *Handler) reauthorizeToolInvocation(q *j.Object) *j.Object {
	scope := objectValue(q.Get("permissionScope"))
	if scope == nil {
		return nil
	}
	origin := objectValue(q.Get("toolInvocation"))
	user := stringValue(origin.Get("user"))
	current := h.setting(user, "load", nil)
	q.Set("observation", h.settings.Checkpoint())
	if current.Get("error") != nil {
		return current.Copy().Merge(j.New("storage", true, "retryable", true))
	}
	return h.authorizeNativeTool(j.New("directory", q.Get("directory"), "userId", user, "scope", scope.Copy().Merge(j.New("settings", current.Get("result"))), "name", origin.Get("name")))
}
