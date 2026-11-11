package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"

	conversations "github.com/aristath/go-conversations"
	identity "github.com/aristath/go-identity"
	response "github.com/aristath/go-llm-response"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

var soulPlaceholder = regexp.MustCompile(`\{\{([a-zA-Z0-9_.-]+)\}\}`)
var soulNoChange = regexp.MustCompile(`(?i)^NO_CHANGE_WARRANTED:\s*`)

type soulFailure struct{ error }

func (e soulFailure) Unwrap() error { return e.error }

func (h *Handler) soulReaction(ctx context.Context, user, operation string, fields *j.Object) (*j.Object, error) {
	if err := h.restoreObservations(ctx); err != nil {
		return nil, err
	}
	q := fields.Copy().Merge(h.thinkingFields(user)).Merge(j.New("op", "autonomy", "action", "mutation", "command", "reaction-review", "operation", operation, "updateReadState", true, "recovering", true))
	reply := h.conversations.Call(q, nil)
	native := objectValue(reply.Get("value"))
	transition := objectValue(native.Get("value"))
	for _, warning := range values(transition.Get("warnings")) {
		log.Printf("Reaction review deferred damaged history: %v", warning)
	}
	for _, id := range values(transition.Get("changed")) {
		h.publishRunActivity(ctx, user, "soul-reaction:"+stringValue(fields.Get("callId"))+":"+stringValue(id), j.New("type", "chat.read-state.updated", "userId", user, "sessionId", id), true)
	}
	if err := h.rememberObservations(ctx); err != nil {
		return nil, err
	}
	if reply.Has("error") {
		return nil, errors.New(stringValue(reply.Get("error")))
	}
	if err := conversationFailure(native); err != nil {
		return nil, err
	}
	return j.New("value", transition.Get("value"), "guard", native.Get("guard")), nil
}

func (h *Handler) soulPrompt(file string, fields *j.Object) (string, error) {
	data, err := storage.ReadFile(filepath.Join(h.appRoot, "data", "soul", file))
	if err != nil {
		return "", err
	}
	return soulPlaceholder.ReplaceAllStringFunc(string(data), func(placeholder string) string {
		key := placeholder[2 : len(placeholder)-2]
		if !fields.Has(key) {
			return placeholder
		}
		if text, ok := fields.Get(key).(string); ok {
			return text
		}
		return string(j.Encode(fields.Get(key)))
	}), nil
}

func soulJob(frame *j.Object, step string) *j.Object {
	return j.New("id", stringValue(frame.Get("callId"))+":"+step, "direct", true, "owner", j.New("userId", frame.Get("user")))
}

// Keep each request and its returned value in the existing opaque continuation.
// Providers and native workflow receipts stay unacknowledged until the terminal
// result is retained, so a lost checkpoint never repeats accepted inference.
func (h *Handler) soulStep(ctx context.Context, frame *j.Object, step, file string, fields *j.Object, magi bool) (string, error) {
	if magi && frame.Get("workspace") == nil {
		reply := h.privateDomainCall(ctx, j.New("domain", "paths", "op", "defaultWorkspace", "user", frame.Get("user")))
		if reply.Has("error") {
			return "", errors.New(stringValue(reply.Get("error")))
		}
		frame.Set("workspace", reply.Get("result"))
	}
	steps := objectValue(frame.Get("steps"))
	entry := objectValue(steps.Get(step))
	if entry == nil {
		prompt, err := h.soulPrompt(file, fields)
		if err != nil {
			return "", err
		}
		entry = j.New("prompt", prompt, "magi", magi)
		steps.Set(step, entry)
	}
	if err := h.retainBackground(soulPublicationContext(ctx, h.done), frame); err != nil {
		return "", err
	}
	if entry.Has("text") {
		return stringValue(entry.Get("text")), nil
	}
	user := stringValue(frame.Get("user"))
	x, err := h.chatExecutionOwner(ctx, user, j.New())
	if err != nil {
		return "", err
	}
	if !magi {
		if host := stringValue(entry.Get("host")); host != "" && host != x.node {
			return "", soulFailure{&conversations.JobOutcomeUnknown{Err: errors.New("SOUL model provider lifetime changed; inspect the original request before repeating it")}}
		}
		entry.Set("host", x.node)
		if err := h.retainBackground(soulPublicationContext(ctx, h.done), frame); err != nil {
			return "", err
		}
	}
	var text string
	if magi {
		request := soulWorkflow(frame, step, "invoke")
		stop := context.AfterFunc(ctx, func() {
			if !errors.Is(context.Cause(ctx), conversations.ErrJobDetached) {
				x.directInvocation(user, request.Copy().Merge(j.New("command", "cancel-invoke")))
			}
		})
		defer stop()
		reply := x.directInvocation(user, request)
		if reply.Has("error") {
			err := errors.New(stringValue(reply.Get("error")))
			if reply.Get("retryable") == true {
				return "", err
			}
			return "", soulFailure{err}
		}
		var ok bool
		text, ok = reply.Get("result").(string)
		if !ok {
			return "", soulFailure{errors.New("MAGI review returned no result")}
		}
	} else {
		settings := objectValue(frame.Get("settings"))
		job := soulJob(frame, step)
		reply, err := x.waitProvider(ctx, job, "tool-effect", j.New("operation", "tool-effect", "job", job, "effect", j.New("kind", "automation-completion", "client", response.ModelConnection(settings.Get("llmBaseUrl"), settings.Get("llmApiKey"), "background"), "params", j.New("model", settings.Get("defaultModel"), "messages", []any{j.New("role", "user", "content", entry.Get("prompt"))}))))
		if err != nil {
			return "", err
		}
		outcome, err := providerOutcome(reply)
		if err != nil {
			return "", soulFailure{err}
		}
		choices := values(objectValue(objectValue(outcome).Get("completion")).Get("choices"))
		if len(choices) > 0 {
			text = j.Trim(stringValue(objectValue(objectValue(choices[0]).Get("message")).Get("content")))
		}
		if text == "" {
			return "", soulFailure{errors.New("Soul update LLM step produced no output")}
		}
	}
	entry.Set("text", text)
	return text, h.retainBackground(soulPublicationContext(ctx, h.done), frame)
}

func soulWorkflow(frame *j.Object, step, command string) *j.Object {
	id := stringValue(frame.Get("callId")) + ":" + step
	entry := objectValue(objectValue(frame.Get("steps")).Get(step))
	return j.New("command", command, "input", j.New("name", "consult_magi", "args", j.New("prompt", entry.Get("prompt")), "callId", id, "owner", j.New("userId", frame.Get("user"), "runId", id, "workspace", frame.Get("workspace")), "resources", []any{}, "dependencies", []any{}))
}

func (h *Handler) soulPipeline(ctx context.Context, frame *j.Object) (*j.Object, error) {
	if frame.Get("decision") != nil {
		return h.ackSoulDecision(soulPublicationContext(ctx, h.done), frame)
	}
	if ctx.Err() != nil && frame.Get("publication") == nil {
		return nil, soulFailure{context.Cause(ctx)}
	}
	if frame.Get("published") != nil {
		ctx = soulPublicationContext(ctx, h.done)
	}
	user := stringValue(frame.Get("user"))
	voice := toolVoice(user, j.New())
	if frame.Get("review") == nil {
		review, err := h.soulReaction(ctx, user, "prepare", j.New())
		if err != nil {
			return nil, err
		}
		frame.Set("review", review)
		if err := h.retainBackground(ctx, frame); err != nil {
			return nil, err
		}
	}
	review := objectValue(frame.Get("review"))
	selected := objectValue(review.Get("value"))
	count := len(values(selected.Get("reactions")))
	if count == 0 {
		return j.New("status", "below-threshold"), nil
	}
	if frame.Get("original") == nil {
		q := h.identityRequest(user)
		q.Op, q.Target = "read", "soul"
		original, err := identityRead(q)
		if err != nil {
			return nil, err
		}
		view, err := identity.ReadSoulView(objectValue(original), voice)
		if err != nil {
			return nil, err
		}
		present := false
		for _, content := range objectValue(view.Get("modules")).Values() {
			present = present || j.Trim(stringValue(content)) != ""
		}
		if !present {
			return nil, soulFailure{errors.New("No SOUL identity content — cannot update")}
		}
		loaded := h.setting(user, "load-device", nil)
		if loaded.Has("error") {
			return nil, errors.New(stringValue(loaded.Get("error")))
		}
		settings := objectValue(loaded.Get("result"))
		if !truthy(settings.Get("defaultModel")) {
			return nil, soulFailure{errors.New("No default model configured — cannot run soul update")}
		}
		frame.Merge(j.New("original", original, "view", view, "settings", settings))
		if err := h.retainBackground(ctx, frame); err != nil {
			return nil, err
		}
	}
	soul := string(j.Pretty(frame.Get("view")))
	summaries, err := h.soulStep(ctx, frame, "summarize", "summarize.md", j.New("reactions", selected.Get("reactions")), false)
	if err != nil {
		return nil, err
	}
	judgment, err := h.soulStep(ctx, frame, "judge", "judge.md", j.New("summaries", summaries, "soul", soul), false)
	if err != nil {
		return nil, err
	}
	result := j.New("reactions", count)
	if !strings.HasPrefix(strings.TrimLeftFunc(judgment, func(r rune) bool { return unicode.IsSpace(r) || r == '\ufeff' }), "CHANGE_WARRANTED:") {
		reason := j.Trim(soulNoChange.ReplaceAllString(judgment, ""))
		if reason == "" {
			reason = j.Trim(judgment)
		}
		result.Merge(j.New("status", "no-change", "reason", reason))
	} else {
		brief, err := h.soulStep(ctx, frame, "brief", "magi-brief.md", j.New("summaries", summaries, "brief", judgment, "soul", soul), true)
		if err != nil {
			return nil, err
		}
		result.Set("status", "magi-rejected")
		if strings.Contains(brief, "CONSENSUS: approve") {
			previous, feedback := "", ""
			for iteration := 1; iteration <= 5; iteration++ {
				format := `Output ONLY a complete JSON object with "modules" (every logical filename and its complete Markdown text, including unchanged and unused modules in your supplied identity) and "compositions" (the complete ordered ` + strings.Join(objectValue(objectValue(frame.Get("view")).Get("compositions")).Keys(), ", ") + ` lists). No code fences. Preserve all text and lists outside the intended change. SOUL-CORE.md must remain in every list. Only your own voice's modules are available; never supply physical -SUBCONSCIOUS filenames or another voice's lists.`
				draft, err := h.soulStep(ctx, frame, fmt.Sprintf("draft-%d", iteration), "draft-soul.md", j.New("brief", judgment, "soul", soul, "magi_feedback", feedback, "previous_draft", previous, "output_format", format), false)
				if err != nil {
					return nil, err
				}
				previous = draft
				result.Merge(j.New("status", "not-approved", "iterations", iteration))
				value, decodeErr := j.Decode([]byte(draft))
				prepared := j.New("error", "Draft must be a JSON object")
				if decodeErr == nil && objectValue(value) != nil {
					prepared = identity.RunSoulProposal(j.New("original", frame.Get("original"), "args", value, "voice", voice, "kind", "draft"))
				}
				if decodeErr != nil || prepared.Has("error") {
					problem := stringValue(prepared.Get("error"))
					if decodeErr != nil {
						problem = decodeErr.Error()
					}
					feedback = "The draft could not be reviewed: " + problem + ". Return the complete valid JSON definition."
					continue
				}
				proposal := objectValue(prepared.Get("result"))
				verdict, err := h.soulStep(ctx, frame, fmt.Sprintf("review-%d", iteration), "magi-review.md", j.New("brief", judgment, "soul", soul, "draft", draft, "summaries", summaries, "changes", proposal.Get("changes")), true)
				if err != nil {
					return nil, err
				}
				feedback = verdict
				if strings.Contains(verdict, "TALLY: 3/3") {
					result, err = h.soulPublish(ctx, frame, proposal.Get("soulDefinition"), count)
					if err != nil {
						return nil, err
					}
					break
				}
			}
		}
	}
	if frame.Get("published") != nil {
		ctx = soulPublicationContext(ctx, h.done)
	}
	if ctx.Err() != nil {
		return nil, soulFailure{context.Cause(ctx)}
	}
	frame.Set("decision", result)
	if err := h.retainBackground(ctx, frame); err != nil {
		return nil, err
	}
	return h.ackSoulDecision(soulPublicationContext(ctx, h.done), frame)
}

func (h *Handler) ackSoulDecision(ctx context.Context, frame *j.Object) (*j.Object, error) {
	result := objectValue(frame.Get("decision"))
	if result.Get("status") != "identity-changed" {
		review := objectValue(frame.Get("review"))
		if _, err := h.soulReaction(ctx, stringValue(frame.Get("user")), "ack", j.New("observed", objectValue(review.Get("value")).Get("observed"), "guard", review.Get("guard"), "callId", frame.Get("callId"))); err != nil {
			return nil, err
		}
	}
	return result, nil
}

func (h *Handler) soulPublish(ctx context.Context, frame *j.Object, definition any, count int) (*j.Object, error) {
	if frame.Get("publication") == nil {
		if err := ctx.Err(); err != nil {
			return nil, soulFailure{context.Cause(ctx)}
		}
		frame.Set("publication", j.New("domain", "identity", "op", "mutate", "action", "save-definition", "user", frame.Get("user"), "target", "soul", "definition", definition, "expected", objectValue(frame.Get("original")).Get("version"), "callId", stringValue(frame.Get("callId"))+":identity"))
	}
	ctx = soulPublicationContext(ctx, h.done)
	for frame.Get("published") == nil {
		if err := h.retainBackground(ctx, frame); err != nil {
			return nil, err
		}
		publication := objectValue(frame.Get("publication")).Copy()
		if publication.Get("op") == "publish" {
			publication.Set("recovering", true)
		}
		reply := h.privateCallContext(ctx, publication)
		if next := objectValue(reply.Get("next")); next != nil {
			frame.Set("publication", next)
			if reply.Has("error") {
				return nil, errors.New(stringValue(reply.Get("error")))
			}
			continue
		}
		if reply.Get("code") == "IDENTITY_CONFLICT" {
			return j.New("status", "identity-changed", "reactions", count), nil
		}
		if reply.Has("error") {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		frame.Set("published", reply.Get("result"))
	}
	if err := h.retainBackground(ctx, frame); err != nil {
		return nil, err
	}
	q := h.identityRequest(stringValue(frame.Get("user")))
	q.Op, q.Target = "read", "soul"
	read, err := identityRead(q)
	if err != nil {
		return nil, err
	}
	if !j.DeepEqual(objectValue(read).Get("soulDefinition"), definition) {
		return nil, soulFailure{errors.New("SOUL update write verification failed")}
	}
	return j.New("status", "updated", "version", objectValue(frame.Get("published")).Get("version"), "reactions", count), nil
}
