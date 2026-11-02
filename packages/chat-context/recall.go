package chatcontext

func recallDecision(memory *Object, minScore float64, seen map[string]bool) string {
	score, ok := memory.Get("score").(float64)
	if !ok || !finite(score) {
		return "no_score"
	}
	if score < minScore {
		return "below_threshold"
	}
	if seen[text(memory.Get("id"))] {
		return "duplicate"
	}
	if trim(text(memory.Get("content"))) == "" {
		return "empty"
	}
	return "included"
}

func RecallDecisions(candidates, previous []any) []any {
	seen := map[string]bool{}
	for _, v := range previous {
		seen[text(v)] = true
	}
	out := []any{}
	for _, v := range candidates {
		entry := object(v)
		memory := object(entry.Get("memory"))
		decision := recallDecision(memory, number(entry.Get("minScore")), seen)
		out = append(out, decision)
		if decision == "included" {
			seen[text(memory.Get("id"))] = true
		}
	}
	return out
}
