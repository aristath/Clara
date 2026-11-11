package response

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"strings"

	chatcontext "github.com/aristath/go-chat-context"
	settings "github.com/aristath/go-settings"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// ExecuteChat owns foreground continuation and recovery. Context objects, live
// run publication and physical tool jobs remain with their existing owners.
func ExecuteChat(ctx context.Context, input *Object, emit Emit, callback Callback) error {
	return ExecuteChatWithRequest(ctx, input, emit, callback, Execute)
}

// ExecuteChatWithRequest composes the ordinary chat interpreter with the
// application's retained physical request lifetime, as ExecuteAgent does.
func ExecuteChatWithRequest(ctx context.Context, input *Object, emit Emit, callback Callback, request func(context.Context, *Object, Emit, Callback) error) error {
	window, err := contextValue("planning-window", input.Get("configuredWindow"), input.Get("modelWindow"))
	if err != nil {
		return err
	}
	activeWindow := num(window)
	newThought, recovery := truth(input.Get("newThought")), false
	hasVisible, executed := false, false
	iterations, corrections, tokenSeq := 0, 0, float64(0)
	resume := obj(input.Get("continuation"))
	if resume != nil {
		activeWindow, newThought, recovery = num(resume.Get("window")), truth(resume.Get("newThought")), truth(resume.Get("recovery"))
		hasVisible, executed = truth(resume.Get("visible")), truth(resume.Get("executed"))
		iterations, corrections, tokenSeq = int(num(resume.Get("iterations"))), int(num(resume.Get("corrections"))), num(resume.Get("tokenSeq"))
	}
	guard := settings.NormalizeToolIntentGuard(input.Get("toolIntentGuard"))
	activity := func(name string, data *Object) error {
		return emit(New("type", "turn-event", "event", New("kind", "activity", "name", name, "data", data)))
	}
	call := func(name string, data *Object) (*Object, error) {
		return callback(New("type", "chat-callback", "name", name, "data", data))
	}
	checkpoint := func(phase string, request *Object) error {
		if !input.Has("continuation") {
			return nil
		}
		_, err := call("checkpoint", New("phase", phase, "request", request, "window", activeWindow, "newThought", newThought, "recovery", recovery,
			"visible", hasVisible, "executed", executed, "iterations", float64(iterations), "corrections", float64(corrections), "tokenSeq", tokenSeq))
		return err
	}
	note := func(message *Object, transient bool) error {
		if transient && text(message.Get("content")) == "" {
			return nil
		}
		_, err := call("append", New("message", message, "transient", transient))
		return err
	}
	finish := func(message string) error {
		return emit(New("type", "chat-result", "result", New("error", message)))
	}
	if resume == nil && truth(guard.Get("enabled")) && text(input.Get("userText")) != "" {
		if matches := intentMatches(text(input.Get("userText")), arr(guard.Get("preTurnPhrases"))); len(matches) > 0 {
			if err := note(New("role", "system", "name", "clara_recovery", "content", chatcontext.FormatContext(obj(input.Get("contextFormats")), "FORMAT_PRE_TURN_GUARD", New("DATA", matchedIntentText(matches)))), true); err != nil {
				return err
			}
			if err := activity("tool_intent_guard.pre_turn", New("matches", matches)); err != nil {
				return err
			}
		}
	}
	for {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		var params *Object
		if resume.Get("phase") == "turn" {
			params = obj(resume.Get("request"))
		} else {
			if err := checkpoint("step", nil); err != nil {
				return err
			}
			state, err := call("state", New())
			if err != nil {
				return err
			}
			if state.Get("thoughtActive") == false {
				return finish("")
			}
			const maxIterations = 100 // Existing run safeguard, before draining queued input.
			if iterations >= maxIterations {
				return finish(fmt.Sprintf("tool-call loop exceeded %d iterations", maxIterations))
			}
			iterations++
			step, err := call("step", New("requestIndex", iterations))
			if err != nil {
				return err
			}
			steered := num(step.Get("steered")) > 0
			if iterations > 1 && !steered && truth(step.Get("hasTranscript")) {
				if _, err := call("split", New()); err != nil {
					return err
				}
			}
			if _, err := call("failures", New()); err != nil {
				return err
			}
			if steered {
				newThought, recovery, hasVisible = false, false, false
				if _, err := call("steer", New("requestIndex", iterations)); err != nil {
					return err
				}
			}
			prepared, err := call("prepare", New("requestIndex", iterations, "contextWindow", activeWindow, "newThought", newThought))
			if err != nil {
				return err
			}
			if js(prepared.Get("tools")) != js(prepared.Get("refreshedTools")) {
				continue
			}
			params = obj(input.Get("request")).Copy().Merge(obj(prepared.Get("request")))
			params.Set("tools", prepared.Get("tools"))
			params.Set("contextWindow", activeWindow)
			params.Set("newThought", newThought)
			if recovery {
				params.Set("reasoningEffort", "off")
			}
			if err := checkpoint("turn", params); err != nil {
				return err
			}
		}
		resume = nil
		if _, err := call("begin-turn", New("requestIndex", iterations)); err != nil {
			return err
		}
		var turn *Object
		err = ExecuteTurnWithRequest(ctx, New("client", input.Get("client"), "request", params, "requestIndex", iterations, "tokenSeq", tokenSeq, "templateDirectory", input.Get("templateDirectory")), func(event *Object) error {
			if event.Get("type") == "turn-result" {
				turn = obj(event.Get("result"))
				return nil
			}
			return emit(event)
		}, callback, request)
		if err != nil {
			if ctx.Err() != nil {
				return context.Cause(ctx)
			}
			status, failure := call("stream-status", New())
			if failure != nil {
				return failure
			}
			isContext, failure := contextValue("context-size-error", err.Error())
			if failure != nil {
				return failure
			}
			if !truth(status.Get("emittedText")) && truth(isContext) {
				smaller := math.Max(512, math.Floor(activeWindow/2))
				if smaller < activeWindow {
					activeWindow = smaller
					continue
				}
			}
			return err
		}
		calls := arr(turn.Get("toolCalls"))
		consumed, err := call("consumed", New("toolCalls", calls))
		if err != nil {
			return err
		}
		hasVisible = hasVisible || Visible(text(turn.Get("emittedContent"))) != ""
		tokenSeq = num(turn.Get("tokenSeq"))
		assistant := New("role", "assistant", "content", nil)
		if text(turn.Get("assistantContent")) != "" {
			assistant.Set("content", turn.Get("assistantContent"))
		}
		if len(calls) == 0 {
			if truth(consumed.Get("steering")) || truth(consumed.Get("failures")) {
				if err := note(assistant, false); err != nil {
					return err
				}
				continue
			}
			if truth(guard.Get("enabled")) && !executed {
				matches := intentMatches(Visible(text(turn.Get("assistantContent"))), arr(guard.Get("postTurnPhrases")))
				if len(matches) > 0 {
					const maxCorrections = 2
					if corrections >= maxCorrections {
						return finish(fmt.Sprintf("tool-intent guard could not resolve missing tool call after %d correction attempts", maxCorrections))
					}
					corrections++
					if err := note(assistant, false); err != nil {
						return err
					}
					if err := note(New("role", "system", "name", "clara_recovery", "content", chatcontext.FormatContext(obj(input.Get("contextFormats")), "FORMAT_POST_TURN_GUARD", New("DATA", matchedIntentText(matches)))), true); err != nil {
						return err
					}
					if err := activity("tool_intent_guard.post_turn", New("requestIndex", iterations, "matches", matches, "correction", corrections)); err != nil {
						return err
					}
					continue
				}
			}
			if truth(input.Get("requiresAnswer")) && !newThought && !hasVisible {
				if recovery {
					return finish("The model did not provide a visible response, even after retrying with thinking disabled.")
				}
				recovery = true
				if err := note(New("role", "system", "name", "clara_recovery", "content", chatcontext.FormatContext(obj(input.Get("contextFormats")), "FORMAT_MISSING_RESPONSE", New())), true); err != nil {
					return err
				}
				if err := activity("chat.response.recovery", New("requestIndex", iterations, "reason", "missing_visible_response")); err != nil {
					return err
				}
				continue
			}
			stopped, err := call("stop-steering", New())
			if err != nil {
				return err
			}
			if truth(stopped.Get("steering")) || truth(stopped.Get("failures")) {
				if err := note(assistant, false); err != nil {
					return err
				}
				continue
			}
			return finish("")
		}
		executed = true
		paired := []any{}
		for _, raw := range calls {
			call := obj(raw)
			f := obj(call.Get("function"))
			arguments := f.Get("arguments")
			if arguments == nil {
				arguments = "{}"
			}
			f = New("name", f.Get("name"), "arguments", arguments)
			paired = append(paired, New("id", call.Get("id"), "type", "function", "function", f))
		}
		assistant.Set("tool_calls", paired)
		if err := note(assistant, false); err != nil {
			return err
		}
		if _, err := call("tools", New("requestIndex", iterations, "toolCalls", calls, "contextWindow", activeWindow)); err != nil {
			return err
		}
	}
}

var intentSpace = rx(`\s+`)

func intentMatches(value string, phrases []any) []any {
	normalize := func(s string) string {
		return j.Trim(intentSpace.ReplaceAllString(strings.ReplaceAll(cases.Lower(language.Und).String(s), "’", "'"), " "))
	}
	value = normalize(value)
	matches := []any{}
	seen := map[string]bool{}
	for _, raw := range phrases {
		phrase := j.Trim(intentSpace.ReplaceAllString(text(raw), " "))
		key := cases.Lower(language.Und).String(phrase)
		if phrase == "" || seen[key] {
			continue
		}
		seen[key] = true
		needle := normalize(phrase)
		matched := strings.Contains(value, needle)
		if !strings.Contains(needle, " ") {
			matched = rx(`(^|[^a-z0-9_])` + regexp.QuoteMeta(needle) + `([^a-z0-9_]|$)`).MatchString(value)
		}
		if value != "" && matched {
			matches = append(matches, phrase)
		}
	}
	return matches
}

func matchedIntentText(matches []any) string {
	words := make([]string, 0, len(matches))
	for _, value := range matches {
		words = append(words, text(value))
	}
	return strings.Join(words, ", ")
}
