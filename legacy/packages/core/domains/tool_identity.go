package domains

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"

	identity "github.com/aristath/go-identity"
	j "github.com/aristath/go-storage/jsonvalue"
)

var identityVerdict = regexp.MustCompile(`(?i)CONSENSUS:[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]*(approve|reject|error)`)

func toolVoice(user string, ctx *j.Object) string {
	if user == "clara" || ctx.Get("profile") == "inner_thought" || ctx.Get("profile") == "inner_autonomy" {
		return "subconscious"
	}
	return "front"
}

func (h *Handler) readIdentityTool(user string, input *j.Object) *j.Object {
	args, ctx := objectValue(input.Get("args")), objectValue(input.Get("context"))
	key, err := h.toolString(args, "key", true)
	if err != nil {
		return j.New("error", err.Error())
	}
	if key != "soul" && key != "user" {
		return j.New("error", "Choose soul or user for the active profile")
	}
	voice := toolVoice(user, ctx)
	if key == "user" && voice == "subconscious" {
		return j.New("result", j.New("ok", false, "text", "Private thinking has its own SOUL modules, not another profile's USER document."))
	}
	value, err := identityRead(identity.Request{Op: "read", Target: key, UsersRoot: filepath.Join(h.root, "users"), User: user, DefaultUser: h.defaultUser})
	if err != nil {
		return fileReply(nil, err)
	}
	original := objectValue(value)
	if key == "user" {
		if args.Has("modules") {
			return j.New("error", "modules applies only to SOUL")
		}
		return j.New("result", j.New("ok", true, "text", "Your USER document.", "data", j.New("key", key, "content", stringValue(original.Get("content")))))
	}
	view, err := identity.ReadSoulView(original, voice)
	if err != nil {
		return fileReply(nil, err)
	}
	modules := objectValue(view.Get("modules"))
	available := []any{}
	for _, name := range modules.Keys() {
		available = append(available, name)
	}
	var result any = available
	text := `Your SOUL module names and ordering. To read module text, call read_identity with modules, for example {"key":"soul","modules":["SOUL-CREATIVITY.md"]}. Reading is optional when you already have the text you need in context.`
	if args.Has("modules") {
		names, ok := args.Get("modules").([]any)
		selected := j.New()
		valid := ok && len(names) > 0
		for _, value := range names {
			name, ok := value.(string)
			if !ok || !modules.Has(name) || selected.Has(name) {
				valid = false
				break
			}
			selected.Set(name, modules.Get(name))
		}
		if !valid {
			return j.New("error", fmt.Sprintf("modules must select distinct names from your SOUL: %s", strings.Join(modules.Keys(), ", ")))
		}
		result = selected
		text = "Your selected SOUL modules. You can propose changes directly with propose_identity_edit; omitted modules stay unchanged."
	}
	return j.New("result", j.New("ok", true, "text", text, "data", j.New("key", key, "modules", result, "compositions", view.Get("compositions"))))
}

func (h *Handler) prepareIdentityTool(user string, input *j.Object) *j.Object {
	args, ctx := objectValue(input.Get("args")), objectValue(input.Get("context"))
	result := func(text string) *j.Object {
		return j.New("result", j.New("result", j.New("ok", false, "text", text)))
	}
	if ctx.Get("agentRunner") != true {
		text, err := h.llmString("tool_results.identity.review_unavailable", nil)
		if err != nil {
			return fileReply(nil, err)
		}
		return result(text)
	}
	key, err := h.toolString(args, "key", true)
	if err != nil {
		return fileReply(nil, err)
	}
	if key != "soul" && key != "user" {
		return result("Choose soul or user for the active profile; another profile's identity cannot be edited here.")
	}
	if key == "user" && toolVoice(user, ctx) == "subconscious" {
		return result("Private thinking can propose SOUL changes, not USER changes.")
	}
	value, err := identityRead(identity.Request{Op: "read", Target: key, UsersRoot: filepath.Join(h.root, "users"), User: user, DefaultUser: h.defaultUser})
	if err != nil {
		return fileReply(nil, err)
	}
	original := objectValue(value)
	rationale, err := h.toolString(args, "rationale", true)
	if err != nil {
		return fileReply(nil, err)
	}
	if key == "user" && (args.Has("modules") || args.Has("compositions")) {
		return j.New("error", "USER uses content; modules/compositions apply only to SOUL")
	}
	state := j.New("user", user, "key", key, "expected", original.Get("version"))
	if state.Get("expected") == nil {
		state.Set("expected", float64(0))
	}
	current := any("(empty)")
	if original.Get("content") != nil {
		current = original.Get("content")
	}
	changes := any("USER document replacement")
	var proposed any
	if key == "soul" {
		reply := identity.RunSoulProposal(j.New("original", original, "args", args, "voice", toolVoice(user, ctx), "kind", "patch"))
		if reply.Get("error") != nil {
			return reply
		}
		prepared := objectValue(reply.Get("result"))
		state.Set("definition", prepared.Get("soulDefinition"))
		state.Set("proposedView", prepared.Get("proposedView"))
		changes = prepared.Get("changes")
		current = string(j.Pretty(prepared.Get("currentView")))
		proposed = string(j.Pretty(prepared.Get("proposedView")))
	} else {
		content, err := h.toolString(args, "content", true)
		if err != nil {
			return fileReply(nil, err)
		}
		state.Set("content", content)
		proposed = content
	}
	prompt, err := h.llmString("identity.magi_proposal", map[string]any{"key": key, "rationale": rationale, "changes": changes, "current": current, "proposed": proposed})
	if err != nil {
		return fileReply(nil, err)
	}
	return j.New("result", j.New("review", state, "prompt", prompt))
}

func (h *Handler) finishIdentityTool(user string, input *j.Object) *j.Object {
	args := objectValue(input.Get("args"))
	state := objectValue(args.Get("review"))
	key := stringValue(state.Get("key"))
	if state.Get("user") != user || key != "soul" && key != "user" {
		return j.New("error", "Identity review belongs to its original profile")
	}
	verdict, err := h.toolString(args, "verdict", false)
	if err != nil {
		return fileReply(nil, err)
	}
	decision := "error"
	if matches := identityVerdict.FindAllStringSubmatch(verdict, -1); len(matches) > 0 {
		decision = strings.ToLower(matches[len(matches)-1][1])
	}
	if decision != "approve" {
		text, err := h.llmString("tool_results.identity.rejected", map[string]any{"verdict": verdict})
		if err != nil {
			// Retain the accepted review while its local presentation is repaired.
			// The host resumes this data continuation without requesting MAGI again.
			return j.New("error", err.Error(), "next", input.Copy(), "delay", 250)
		}
		return j.New("result", j.New("ok", false, "text", text, "data", j.New("verdict", verdict, "decision", decision)))
	}
	q := objectValue(input.Get("pending"))
	if q == nil {
		q = j.New("domain", "identity", "op", "mutate", "action", "save", "user", user, "target", key, "content", state.Get("content"), "expected", state.Get("expected"), "callId", input.Get("callId"), "now", input.Get("now"))
		if state.Get("definition") != nil {
			q.Set("action", "save-definition")
			q.Set("definition", state.Get("definition"))
		}
	}
	q = q.Copy()
	if input.Get("recovering") == true {
		q.Set("recovering", true)
	}
	reply := h.privateCall(q)
	retain := func(next *j.Object) *j.Object {
		outer := input.Copy()
		outer.Del("recovering")
		outer.Set("pending", next)
		reply.Set("next", outer)
		return reply
	}
	if next := objectValue(reply.Get("next")); next != nil {
		return retain(next)
	}
	if reply.Get("code") == "IDENTITY_CONFLICT" {
		data := j.New("decision", "outdated")
		if state.Get("definition") != nil {
			data.Set("proposed_soul", state.Get("proposedView"))
		} else {
			data.Set("proposed_content", state.Get("content"))
		}
		return j.New("result", j.New("ok", false, "text", reply.Get("error"), "data", data))
	}
	if reply.Get("error") != nil {
		return reply
	}
	text, err := h.llmString("tool_results.identity.approved", map[string]any{"key": key, "verdict": verdict})
	if err != nil {
		reply.Set("error", err.Error())
		reply.Set("delay", 250)
		return retain(q) // The canonical identity receipt keeps an accepted save accepted.
	}
	reply.Set("result", text)
	return reply
}
