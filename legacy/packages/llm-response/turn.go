package response

import (
	"context"
	"errors"
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
)

var errSuperseded = errors.New("Retry superseded by new user input")

// ExecuteTurn interprets a foreground model stream. Its host publishes the
// ordered events and retains run checkpoints; interpretation stays in Go.
func ExecuteTurn(ctx context.Context, input *Object, emit Emit, callback Callback) error {
	return ExecuteTurnWithRequest(ctx, input, emit, callback, Execute)
}

// ExecuteTurnWithRequest keeps stream interpretation identical when its host
// retains the physical request independently of the current observer.
func ExecuteTurnWithRequest(ctx context.Context, input *Object, emit Emit, callback Callback, request func(context.Context, *Object, Emit, Callback) error) error {
	requestInput := obj(input.Get("request"))
	model, requestIndex := requestInput.Get("model"), input.Get("requestIndex")
	attempt, tokenSeq := 0, num(input.Get("tokenSeq"))
	content, emitted, pending, held := "", "", "", ""
	sawFirst := false
	var usage *Object
	calls := Calls{}
	think, source, reasoning, output := &Wrapper{}, &Source{prefix: true}, &Reasoning{lineStart: true}, &Protocol{lineStart: true}
	activity := func(name string, data *Object) error {
		return emit(New("type", "turn-event", "event", New("kind", "activity", "name", name, "data", data)))
	}
	render := func(s string) error {
		if s == "" {
			return nil
		}
		emitted += s
		return emit(New("type", "turn-event", "event", New("kind", "text", "text", s)))
	}
	first := func(channel string) error {
		if sawFirst {
			return nil
		}
		sawFirst = true
		return activity("llm.first_token", New("model", model, "requestIndex", requestIndex, "attempt", attempt, "channel", channel, "tokenSeq", tokenSeq+1))
	}
	token := func(channel, s string) error {
		if err := first(channel); err != nil {
			return err
		}
		tokenSeq++
		return activity("llm.token", New("model", model, "requestIndex", requestIndex, "attempt", attempt, "channel", channel, "tokenSeq", tokenSeq, "text", s))
	}
	filtered := func(s string) error {
		if s == "" {
			return nil
		}
		visible := output.Push(s, false)
		content += visible
		return render(visible)
	}
	chunk := func(s string) error { return filtered(source.Push(s, false)) }
	flush := func() error {
		if pending == "" {
			return nil
		}
		if err := token("reasoning", pending); err != nil {
			return err
		}
		s := think.Push("reasoning", pending)
		pending = ""
		return chunk(s)
	}
	pushReasoning := func(s string, final bool) string {
		out := ""
		for _, raw := range reasoning.Push(s, final) {
			part := obj(raw)
			switch part.Get("kind") {
			case "hold":
				held += text(part.Get("text"))
			case "flush":
				out += held
				held = ""
			default:
				out += text(part.Get("text"))
			}
		}
		return out
	}
	emitContent := func(s string) error {
		if s == "" {
			return nil
		}
		if err := token("content", s); err != nil {
			return err
		}
		return chunk(think.Push("content", s))
	}
	if err := activity("llm.request.started", New("model", model, "requestIndex", requestIndex, "phase", "prefill")); err != nil {
		return err
	}
	params, err := BuildModelRequest(requestInput, false, text(input.Get("templateDirectory")))
	if err != nil {
		return err
	}
	streamErr := request(ctx, New("client", input.Get("client"), "contextWindow", requestInput.Get("contextWindow"), "params", params, "protected", true, "templateDirectory", input.Get("templateDirectory"), "options", New("onRequest", true, "onLoopDetected", true)), func(event *Object) error {
		if event.Get("type") != "chunk" {
			return emit(event)
		}
		value := obj(event.Get("chunk"))
		stats := obj(value.Get("usage"))
		if total, ok := stats.Get("total_tokens").(float64); ok && total > 0 {
			usage = New("totalTokens", total)
			for _, pair := range [][2]string{{"prompt_tokens", "promptTokens"}, {"completion_tokens", "completionTokens"}} {
				if n, ok := stats.Get(pair[0]).(float64); ok {
					usage.Set(pair[1], n)
				}
			}
		}
		choices := arr(value.Get("choices"))
		var delta *Object
		if len(choices) > 0 {
			delta = obj(obj(choices[0]).Get("delta"))
		}
		parts := Delta(delta, true)
		if s := text(parts.Get("reasoning")); s != "" {
			if err := first("reasoning"); err != nil {
				return err
			}
			pending += s
		}
		if raw := delta.Get("content"); truth(raw) {
			if err := first("content"); err != nil {
				return err
			}
			if err := flush(); err != nil {
				return err
			}
			if err := emitContent(pushReasoning(j.String(raw), false)); err != nil {
				return err
			}
		}
		if delta.Has("tool_calls") && delta.Get("tool_calls") != nil {
			if err := flush(); err != nil {
				return err
			}
			for _, raw := range arr(delta.Get("tool_calls")) {
				call := obj(raw)
				if call == nil {
					continue
				}
				f := obj(call.Get("function"))
				data := New("requestIndex", requestIndex)
				for _, field := range []struct {
					source   *Object
					from, to string
				}{
					{call, "index", "callIndex"}, {call, "id", "toolCallId"}, {f, "name", "nameDelta"}, {f, "arguments", "argumentsDelta"},
				} {
					if field.source.Has(field.from) {
						data.Set(field.to, field.source.Get(field.from))
					}
				}
				if err := activity("tool.call.delta", data); err != nil {
					return err
				}
				calls.Add(call, true)
			}
		}
		return nil
	}, func(event *Object) (*Object, error) {
		if event.Get("type") == "loop" {
			attempt++
			content, emitted, pending, held = "", "", "", ""
			sawFirst, usage, calls = false, nil, Calls{}
			think, source, reasoning, output = &Wrapper{}, &Source{prefix: true}, &Reasoning{lineStart: true}, &Protocol{lineStart: true}
		}
		if event.Get("type") == "request" {
			// Recheck retry admission before budgeting or saving an obsolete request.
			if attempt > 0 {
				ack, err := callback(New("type", "request-check", "request", event.Get("request")))
				if err != nil {
					return nil, err
				}
				if truth(ack.Get("superseded")) {
					return nil, errSuperseded
				}
			}

		}
		ack, err := callback(event)
		if err == nil && truth(ack.Get("superseded")) {
			err = errSuperseded
		}
		return ack, err
	})
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	if errors.Is(streamErr, errSuperseded) {
		streamErr = nil
	}
	if streamErr == nil {
		if err := flush(); err != nil {
			return err
		}
		if err := emitContent(pushReasoning("", true)); err != nil {
			return err
		}
	}
	if err := filtered(source.Push("", true)); err != nil {
		return err
	}
	finished := New("model", model, "requestIndex", requestIndex, "sawFirstToken", sawFirst)
	if usage != nil {
		finished.Set("totalTokens", usage.Get("totalTokens"))
	}
	if err := activity("llm.request.finished", finished); err != nil {
		return err
	}
	if err := chunk(think.Finalize()); err != nil {
		return err
	}
	tail := output.Push("", true)
	content += tail
	if err := render(tail); err != nil {
		return err
	}
	toolCalls := calls.Result(true)
	recovered := false
	if len(toolCalls) == 0 {
		fromContent := strings.Contains(content, "<tool_call>")
		recovery := ""
		if fromContent {
			recovery = content
		} else if streamErr != nil {
			recovery = streamErr.Error()
		}
		if strings.Contains(recovery, "<tool_call>") {
			xml := XML(ExecutableProtocol(recovery))
			if len(xml) > 0 {
				ack, err := callback(New("type", "xml-ids", "calls", xml))
				if err != nil {
					return err
				}
				recovered = streamErr != nil && !fromContent
				if fromContent {
					content = StripXML(content)
				}
				for i, raw := range arr(ack.Get("calls")) {
					call := obj(raw)
					toolCalls = append(toolCalls, New("index", i, "id", call.Get("id"), "type", "function", "function", New("name", call.Get("name"), "arguments", call.Get("arguments"))))
				}
			}
		}
	}
	if streamErr != nil && !recovered {
		return streamErr
	}
	if usage != nil {
		if err := emit(New("type", "turn-event", "event", New("kind", "usage", "usage", New("model", model, "requestIndex", requestIndex).Merge(usage)))); err != nil {
			return err
		}
	}
	lastUsage := any(0)
	if usage != nil {
		lastUsage = usage.Get("totalTokens")
	}
	return emit(New("type", "turn-result", "result", New("assistantContent", content, "emittedContent", emitted, "toolCalls", FirstCall(toolCalls), "lastUsageTokens", lastUsage, "tokenSeq", tokenSeq)))
}
