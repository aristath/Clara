package response

import (
	"context"
	"math"
	"strconv"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// ExecuteAgent owns a complete model/tool exchange. Context materialization and
// physical tool execution remain acknowledged data callbacks to their owners.
// An interrupted pipe is not a queue and never replays an invocation.
func ExecuteAgent(ctx context.Context, input *Object, emit Emit, callback Callback) error {
	return ExecuteAgentWithRequest(ctx, input, emit, callback, Execute)
}

// ExecuteAgentWithRequest uses the same interpreter when the application owns
// a retained physical request transport outside its replaceable Core process.
func ExecuteAgentWithRequest(ctx context.Context, input *Object, emit Emit, callback Callback, request func(context.Context, *Object, Emit, Callback) error) error {
	messages := append([]any{}, arr(input.Get("messages"))...)
	rounds, maxRounds := max(0, int(num(input.Get("rounds")))), float64(40)
	if input.Get("maxRounds") != nil {
		maxRounds = num(input.Get("maxRounds"))
	}
	if !finite(maxRounds) {
		maxRounds = 40
	}
	maxRounds = math.Max(1, math.Min(100, math.Floor(maxRounds)))
	content := ""
	finish := func(reason string) error {
		return emit(New("type", "agent-result", "result", New("content", content, "messages", messages, "rounds", rounds, "stoppedReason", reason)))
	}
	for {
		if ctx.Err() != nil {
			return finish("aborted")
		}
		prepared, err := callback(New("type", "prepare", "messages", messages, "round", rounds))
		if err != nil {
			return err
		}
		requestInput := obj(input.Get("request")).Copy().Merge(obj(prepared.Get("request")))
		params, err := BuildModelRequest(requestInput, true, "")
		if err != nil {
			return err
		}
		turnContent := ""
		calls := Calls{}
		err = request(ctx, New("client", input.Get("client"), "contextWindow", requestInput.Get("contextWindow"), "params", params, "protected", true, "templateDirectory", input.Get("templateDirectory"), "options", input.Get("options")), func(event *Object) error {
			if event.Get("type") != "chunk" {
				return emit(event)
			}
			choices := arr(obj(event.Get("chunk")).Get("choices"))
			if len(choices) == 0 {
				return nil
			}
			delta := obj(obj(choices[0]).Get("delta"))
			parts := Delta(delta, false)
			for _, channel := range []string{"reasoning", "content"} {
				if value := text(parts.Get(channel)); value != "" {
					if channel == "content" {
						turnContent += value
					}
					if err := emit(New("type", "agent-event", "event", New("kind", channel, "text", value))); err != nil {
						return err
					}
				}
			}
			for _, fragment := range arr(delta.Get("tool_calls")) {
				calls.Add(obj(fragment), false)
			}
			return nil
		}, callback)
		if err != nil {
			return err
		}
		selected := calls.Result(false)
		turn, err := callback(New("type", "call-ids", "calls", selected))
		if err != nil {
			return err
		}
		// Missing call IDs follow the surviving execution host's allocator.
		if turn.Has("calls") {
			selected = arr(turn.Get("calls"))
		}
		if len(selected) > 1 {
			selected = selected[:1]
		}
		if _, err := callback(New("type", "turn", "calls", selected)); err != nil {
			return err
		}
		content = turnContent
		assistant := New("role", "assistant", "content", nil)
		if content != "" {
			assistant.Set("content", content)
		}
		if len(selected) == 0 {
			messages = append(messages, assistant)
			return finish("done")
		}
		call := obj(selected[0])
		assistant.Set("tool_calls", []any{New("id", call.Get("id"), "type", "function", "function", New("name", call.Get("name"), "arguments", call.Get("arguments")))})
		messages = append(messages, assistant)
		if float64(rounds) >= maxRounds {
			return finish("max_rounds")
		}
		rounds++
		if err := emit(New("type", "agent-event", "event", New("kind", "tool-start", "call", call))); err != nil {
			return err
		}
		message, err := executeAgentTool(call, input, callback)
		if err != nil {
			return err
		}
		if err := emit(New("type", "agent-event", "event", New("kind", "tool-result", "call", call, "message", message))); err != nil {
			return err
		}
		messages = append(messages, message.Without("observations"))
		messages = append(messages, arr(message.Get("observations"))...)
	}
}

func executeAgentTool(call, input *Object, callback Callback) (*Object, error) {
	message := New("role", "tool", "tool_call_id", call.Get("id"))
	arguments := text(call.Get("arguments"))
	if arguments == "" {
		arguments = "{}"
	}
	args, err := j.Decode([]byte(arguments))
	if err != nil {
		return message.Merge(New("content", "Error: malformed arguments: "+text(call.Get("arguments")))), nil
	}
	reply, err := callback(New("type", "tool", "call", call, "args", args))
	if err != nil {
		return nil, err
	}
	if reply.Has("error") {
		return message.Merge(New("content", "Error: "+text(reply.Get("error")))), nil
	}
	result := reply.Get("result")
	output := text(result)
	if object := obj(result); object != nil {
		output = text(object.Get("text"))
		if len(arr(object.Get("observations"))) > 0 {
			message.Set("observations", object.Get("observations"))
		}
	}
	const limit = 64 * 1024 // Existing model projection limit; full results remain with their owner.
	if size := len(j.CodeUnits(output)); size > limit {
		output = strings.NewReplacer("{{size}}", strconv.Itoa(size), "{{limit}}", strconv.Itoa(limit)).Replace(text(input.Get("resultLimitTemplate")))
	}
	return message.Merge(New("content", output)), nil
}
