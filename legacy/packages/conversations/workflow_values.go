package conversations

import (
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func workflowOutputs(results []any) *Object {
	output := New()
	for _, field := range []string{"attachments", "artifacts"} {
		rows, indices := []any{}, map[string]int{}
		for _, value := range results {
			for _, item := range arr(obj(value).Get(field)) {
				key := string(Encode(item))
				if field == "attachments" {
					key = str(obj(item).Get("assetId"))
				}
				if index, exists := indices[key]; exists {
					rows[index] = item
				} else {
					indices[key] = len(rows)
					rows = append(rows, item)
				}
			}
		}
		if len(rows) > 0 {
			output.Set(field, rows)
		}
	}
	return output
}

var workflowVote = workflowRegexp(`(?:^|[\r\n\x{2028}\x{2029}])\s*vote:\s*(approve|reject)\s*\r?\n\s*reasoning:\s*([^\r\n]+)`)
var workflowConsensus = workflowRegexp(`consensus:\s*(approve|reject|error)`)
var workflowTally = workflowRegexp(`tally:\s*(\d)\s*/\s*3`)

// These labels are ASCII. Folding them explicitly avoids Go accepting long-s
// as an ASCII s, while byte offsets retain the reviewer's original reasoning.
func workflowLowerASCII(text string) string {
	data := []byte(text)
	for index, value := range data {
		if value >= 'A' && value <= 'Z' {
			data[index] = value + ('a' - 'A')
		}
	}
	return string(data)
}
func workflowMagiVote(text string) *Object {
	lower := workflowLowerASCII(text)
	matches := workflowVote.FindAllStringSubmatchIndex(lower, -1)
	if len(matches) == 0 {
		return nil
	}
	match := matches[len(matches)-1]
	return New("vote", lower[match[2]:match[3]], "reasoning", j.Trim(text[match[4]:match[5]]))
}

func workflowMagi(results []any) *Object {
	votes := []any{}
	approvals, complete := 0, true
	at := func(index int) *Object {
		if index < len(results) {
			return obj(results[index])
		}
		return nil
	}
	for index, agent := range workflowReviewers {
		result := at(index)
		vote := New("agent", agent)
		parsed := workflowMagiVote(str(result.Get("text")))
		if truth(result.Get("ok")) && parsed != nil {
			vote.Set("vote", parsed.Get("vote"))
			vote.Set("reasoning", parsed.Get("reasoning"))
		} else {
			reason := result.Get("text")
			if reason == nil {
				reason = "Reviewer result is missing."
			}
			vote.Set("reasoning", reason)
			complete = false
		}
		if vote.Get("vote") == "approve" {
			approvals++
		}
		votes = append(votes, vote)
	}
	decision := "error"
	if complete {
		decision = "reject"
		if approvals >= 2 {
			decision = "approve"
		}
	}
	lines := []string{"=== MAGI VERDICT ===", "CONSENSUS: " + decision, "TALLY: " + string(Encode(float64(approvals))) + "/3"}
	dissent := []string{}
	for _, value := range votes {
		vote := obj(value)
		name := strings.TrimPrefix(str(vote.Get("agent")), "magi-")
		choice := str(vote.Get("vote"))
		if choice == "" {
			choice = "error"
		}
		lines = append(lines, strings.ToUpper(name)+": "+choice+" — "+str(vote.Get("reasoning")))
		if vote.Get("vote") != decision {
			dissent = append(dissent, name+": "+str(vote.Get("reasoning")))
		}
	}
	dissentText := strings.Join(dissent, "; ")
	if dissentText == "" {
		dissentText = "none"
	}
	lines = append(lines, "DISSENT: "+dissentText, "=== END VERDICT ===")
	return New("ok", complete, "text", strings.Join(lines, "\n"), "data", New("decision", decision, "votes", votes))
}
func workflowReviewedMagi(results []any) *Object {
	expected := workflowMagi(results)
	if !truth(expected.Get("ok")) {
		return expected
	}
	var verdict *Object
	if len(results) > len(workflowReviewers) {
		verdict = obj(results[len(workflowReviewers)])
	}
	if !truth(verdict.Get("ok")) {
		if verdict != nil {
			return verdict
		}
		return New("ok", false, "text", "MAGI aggregator response is missing.")
	}
	consensus := workflowConsensus.FindAllStringSubmatch(workflowLowerASCII(str(verdict.Get("text"))), -1)
	tally := workflowTally.FindAllStringSubmatch(workflowLowerASCII(str(verdict.Get("text"))), -1)
	approvals := 0
	for _, vote := range arr(obj(expected.Get("data")).Get("votes")) {
		if obj(vote).Get("vote") == "approve" {
			approvals++
		}
	}
	if len(consensus) == 0 || strings.ToLower(consensus[len(consensus)-1][1]) != obj(expected.Get("data")).Get("decision") || len(tally) == 0 || tally[len(tally)-1][1] != string(Encode(float64(approvals))) {
		return New("ok", false, "text", "MAGI's verdict did not match the saved reviewer votes; the review remains unapplied.", "data", New("reviews", expected.Get("data")))
	}
	result := verdict.Copy()
	result.Set("data", expected.Get("data"))
	return result
}
