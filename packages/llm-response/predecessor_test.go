package response

import (
	"encoding/base64"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"strings"
	"testing"
)

func TestPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	value, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	root := obj(value)
	value, err = j.DecodeSpecialNumbers(root, arr(root.Get("numbers")))
	if err != nil {
		t.Fatal(err)
	}
	root = obj(value)
	for index, v := range arr(root.Get("cases")) {
		c := obj(v)
		var actual any
		var err error
		switch c.Get("op") {
		case "guard-clock", "guard-extent":
			// These retired RPC bookkeeping operations had no model-facing result.
			// Actual request tests exercise native timers, bounded tails and cancellation.
			continue
		case "history":
			actual = History(arr(arr(c.Get("args"))[0]))
		case "rejects-system":
			actual = RejectsSystem(obj(arr(c.Get("args"))[0]))
		case "system-fallback":
			if plan := SystemFallback(arr(arr(c.Get("args"))[0])); plan != nil {
				actual = plan
			}
		case "guard-scan":
			args := arr(c.Get("args"))
			data, failure := base64.StdEncoding.DecodeString(text(args[0]))
			if failure != nil {
				t.Fatal(failure)
			}
			guard := Guard{buffer: data, config: New("repeats", args[1])}
			actual = guard.Scan()
		default:
			actual, err = Run(c)
		}
		if err != nil {
			t.Errorf("case%d %s: %v", index, text(c.Get("op")), err)
			continue
		}
		if c.Get("op") == "history" || c.Get("op") == "system-fallback" {
			if actual != nil {
				actual = materialize(arr(actual), arr(arr(c.Get("args"))[0]))
			}
		}
		if !j.DeepEqual(wire(actual), c.Get("value")) {
			t.Errorf("case%d %s\ngot %s\nwant%s", index, text(c.Get("op")), js(actual), js(c.Get("value")))
		}
	}
	for index, v := range arr(root.Get("sessions")) {
		c := obj(v)
		var state any
		held := []string{}
		for at, v := range arr(c.Get("steps")) {
			step := obj(v)
			args := arr(step.Get("args"))
			kind := text(c.Get("kind"))
			var reply any
			var err error
			if kind == "wrapper" {
				reply, err = Run(New("op", "wrap", "args", append([]any{state, step.Get("method")}, args...)))
			} else {
				reply, err = Run(New("op", kind+"-push", "args", append([]any{state}, args...)))
			}
			r := obj(reply)
			state = r.Get("state")
			actual := r.Get("output")
			if kind == "reasoning" {
				actual = ""
				out := ""
				for _, v := range arr(r.Get("parts")) {
					p := obj(v)
					switch p.Get("kind") {
					case "hold":
						held = append(held, text(p.Get("text")))
					case "flush":
						out += strings.Join(held, "")
						held = nil
					case "text":
						out += text(p.Get("text"))
					}
				}
				actual = out
			}
			if err != nil || !j.DeepEqual(wire(actual), step.Get("value")) {
				t.Errorf("session%d %s step%d got%s err%v want%s", index, kind, at, js(actual), err, js(step.Get("value")))
			}
		}
	}

}
func materialize(plan, messages []any) []any {
	out := []any{}
	for _, v := range plan {
		p := obj(v)
		if p.Has("message") {
			out = append(out, p.Get("message"))
		} else {
			m := messages[int(num(p.Get("index")))]
			if truth(p.Get("withoutCalls")) {
				m = obj(m).Without("tool_calls")
			}
			out = append(out, m)
		}
	}
	return out
}

func wire(v any) any { result, _ := j.Decode(j.Encode(v)); return result }
