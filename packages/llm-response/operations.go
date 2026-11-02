package response

import (
	"encoding/base64"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
)

func Run(q *Object) (any, error) {
	args := arr(q.Get("args"))
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	switch text(q.Get("op")) {
	case "reasoning-push":
		r := ReasoningState(obj(arg(0)))
		parts := r.Push(j.String(arg(1)), truth(arg(2)))
		return New("state", r.State(), "parts", parts), nil
	case "source-push":
		g := SourceState(obj(arg(0)))
		output := g.Push(j.String(arg(1)), truth(arg(2)))
		return New("state", g.State(), "output", output, "passthrough", !g.prefix), nil
	case "wrap":
		w := Wrapper{mode: text(arg(0))}
		output := ""
		if arg(1) == "finalize" {
			output = w.Finalize()
		} else {
			output = w.Push(text(arg(2)), text(arg(3)))
		}
		return New("state", w.mode, "output", output), nil
	case "delta":
		return Delta(obj(arg(0)), false), nil
	case "reasoning-delta":
		return Delta(obj(arg(0)), true).Get("reasoning"), nil
	case "guard-clock":
		return GuardClock(num(arg(0)), arg(1), num(arg(2)), truth(arg(3))), nil
	case "guard-scan", "guard-extent":
		data, err := base64.StdEncoding.DecodeString(text(arg(0)))
		if err != nil {
			return nil, err
		}
		guard := Guard{buffer: data, config: New("repeats", arg(1))}
		if q.Get("op") == "guard-extent" {
			return guard.Extent(num(arg(1))), nil
		}
		return guard.Scan(), nil
	case "guard-text":
		delta := obj(arg(0))
		out := []any{Delta(delta, true).Get("reasoning"), text(delta.Get("content"))}
		if truth(delta.Get("tool_calls")) {
			out = append(out, string(j.Encode(delta.Get("tool_calls"))))
		}
		return out, nil
	case "guard-config":
		return GuardConfig(obj(arg(0))), nil
	case "calls", "chat-calls":
		c := Calls{}
		chat := q.Get("op") == "chat-calls"
		for _, v := range arr(arg(0)) {
			c.Add(obj(v), chat)
		}
		return c.Result(chat), nil
	case "first-call":
		return FirstCall(arr(arg(0))), nil
	case "xml":
		return XML(text(arg(0))), nil
	case "strip-xml":
		return StripXML(text(arg(0))), nil
	case "visible":
		return Visible(text(arg(0))), nil
	case "history":
		return History(arr(arg(0))), nil
	case "rejects-system":
		return RejectsSystem(obj(arg(0))), nil
	case "system-fallback":
		plan := SystemFallback(arr(arg(0)))
		if plan == nil {
			return nil, nil
		}
		return plan, nil
	}
	return nil, fmt.Errorf("Unknown response operation %s", text(q.Get("op")))
}
