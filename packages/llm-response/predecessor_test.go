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
		case "delta":
			actual = Delta(obj(arr(c.Get("args"))[0]), false)
		case "reasoning-delta":
			actual = Delta(obj(arr(c.Get("args"))[0]), true).Get("reasoning")
		case "calls":
			calls := Calls{}
			for _, delta := range arr(arr(c.Get("args"))[0]) {
				calls.Add(obj(delta), false)
			}
			actual = calls.Result(false)
		case "xml":
			actual = XML(text(arr(c.Get("args"))[0]))
		case "strip-xml":
			actual = StripXML(text(arr(c.Get("args"))[0]))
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
		reasoning, source, wrapper := &Reasoning{lineStart: true}, &Source{prefix: true}, &Wrapper{}
		held := []string{}
		for at, v := range arr(c.Get("steps")) {
			step := obj(v)
			args := arr(step.Get("args"))
			kind := text(c.Get("kind"))
			actual := ""
			switch kind {
			case "wrapper":
				if step.Get("method") == "finalize" {
					actual = wrapper.Finalize()
				} else {
					actual = wrapper.Push(text(args[0]), text(args[1]))
				}
			case "source":
				actual = source.Push(j.String(args[0]), truth(args[1]))
			case "reasoning":
				for _, v := range reasoning.Push(j.String(args[0]), truth(args[1])) {
					p := obj(v)
					switch p.Get("kind") {
					case "hold":
						held = append(held, text(p.Get("text")))
					case "flush":
						actual += strings.Join(held, "")
						held = nil
					case "text":
						actual += text(p.Get("text"))
					}
				}
			}
			if !j.DeepEqual(wire(actual), step.Get("value")) {
				t.Errorf("session%d %s step%d got%s want%s", index, kind, at, js(actual), js(step.Get("value")))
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
