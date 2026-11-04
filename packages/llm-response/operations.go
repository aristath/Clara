package response

import (
	"context"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
)

func Run(q *Object) (any, error) { return RunContext(context.Background(), q) }
func RunContext(ctx context.Context, q *Object) (any, error) {
	args := arr(q.Get("args"))
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	switch text(q.Get("op")) {
	case "metadata-cancel":
		return nil, nil
	case "metadata-health", "metadata-context", "metadata-router-request":
		return Metadata(ctx, text(q.Get("op")), obj(arg(0)))
	case "normalize-request":
		return NormalizeRequest(obj(arg(0))), nil
	case "template-read":
		return ReadTemplate(text(arg(0)), text(arg(1)))
	case "template-save":
		return SaveTemplate(text(arg(0)), text(arg(1)), truth(arg(2)), text(arg(3)), text(arg(4)))
	case "templates":
		return ActiveTemplates(text(arg(0)))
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
	}
	return nil, fmt.Errorf("Unknown response operation %s", text(q.Get("op")))
}
