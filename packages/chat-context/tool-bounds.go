package chatcontext

import (
	"math"

	j "github.com/aristath/go-storage/jsonvalue"
)

func ResultContextBudget(window float64) float64 {
	return math.Max(512, math.Min(modelResultBytes, math.Floor(window/32)))
}
func ProjectToolResult(result *Object, id string, budget float64) *Object {
	if float64(len(j.UTF8(js(result)))) <= budget {
		return nil
	}
	return New("ok", result.Get("ok"), "text", previewText(text(result.Get("text")), math.Max(0, math.Floor(budget/4))), "data", New("result_id", id, "output_omitted", true, "instruction", "Read the exact saved output with read_tool_result. Do not repeat an action to recover its output."))
}

func BoundedResult(s string, resultID any, budget float64) string {
	if float64(len(j.UTF8(s))) <= budget {
		return s
	}
	receipt := "Output could not be saved for retrieval. Inspect the existing action and chat history before continuing."
	if truth(resultID) {
		receipt = "Exact output: " + text(resultID) + ". Use read_tool_result to page it."
	}
	return previewText(s, math.Max(0, budget-512)) + "\n[Output omitted from model context.] " + receipt + " Do not repeat the action."
}
func OversizedCalls(messages []any, budget float64) []any {
	out := []any{}
	for _, v := range messages {
		m := object(v)
		if m.Get("role") != "assistant" {
			continue
		}
		for _, v := range array(m.Get("tool_calls")) {
			call := object(v)
			if call.Get("type") == "function" && exceedsResultBudget(text(object(call.Get("function")).Get("arguments")), budget) {
				out = append(out, call.Get("id"))
			}
		}
	}
	return out
}
func BoundTools(messages []any, jobs *Object, budget float64) *Object {
	out, changed := []any{}, []any{}
	for _, v := range messages {
		m := object(v)
		change := false
		if m.Get("role") == "tool" {
			if s, ok := m.Get("content").(string); ok {
				m = m.Copy().Merge(New("content", BoundedResult(s, nil, budget)))
				change = true
			}
		} else if m.Get("role") == "assistant" && len(array(m.Get("tool_calls"))) > 0 {
			calls := []any{}
			for _, v := range array(m.Get("tool_calls")) {
				call := object(v)
				f := object(call.Get("function"))
				if call.Get("type") == "function" && exceedsResultBudget(text(f.Get("arguments")), budget) {
					args := New("arguments_omitted", true)
					id := j.String(jobs.Get(text(call.Get("id"))))
					if jobs.Has(text(call.Get("id"))) {
						args.Set("arguments_id", "job:"+id+":arguments")
					} else {
						args.Set("history", "read_chat_messages")
					}
					call = call.Copy().Merge(New("function", f.Copy().Merge(New("arguments", js(args)))))
				}
				calls = append(calls, call)
			}
			m = m.Copy().Merge(New("tool_calls", calls))
			change = true
		}
		out = append(out, m)
		changed = append(changed, change)
	}
	return New("messages", out, "changed", changed)
}
func exceedsResultBudget(s string, budget float64) bool { return !(float64(len(j.UTF8(s))) <= budget) }
func CompletionAvailable(input *Object) float64 {
	window := number(input.Get("contextWindow"))
	if !finite(window) || window <= 0 {
		return math.Inf(1)
	}
	return math.Floor(window) - Margin(window) - Estimate(array(input.Get("messages")), array(input.Get("tools")), "safety")
}
func normalizedMaxTokens(v any) float64 {
	n := number(v)
	if !finite(n) {
		return maxOutputTokens
	}
	return math.Max(1, math.Min(maxOutputTokens, math.Floor(n)))
}
