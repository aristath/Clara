package conversations

import (
	"fmt"
	"math"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Only a retention throttle, not a second result store. Requests hold autonomyMutex.
var resultCleanup = map[string]float64{}

func (a *autonomyRequest) toolResults(jobs *jobStore) (any, error) {
	q := a.q
	switch str(q.Get("command")) {
	case "materialize-context":
		return a.materializeResultContext(jobs), nil
	case "materialize-owned":
		return a.ownedResultMaterialize(jobs)
	case "retrieval-instruction":
		return ResultRetrievalInstruction(str(q.Get("id"))), nil
	case "checkpoint-parts":
		parts := []any{}
		for _, value := range arr(q.Get("messages")) {
			text := str(obj(value).Get("content"))
			if strings.HasPrefix(text, toolCheckpointPrefix) {
				id := strings.SplitN(strings.TrimPrefix(text, toolCheckpointPrefix), "\n", 2)[0]
				parts = append(parts, New("type", "tool_result", "id", id, "name", "runtime_checkpoint", "result", text))
			}
		}
		return parts, nil
	case "failure-context":
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		return jobs.failureContext(q)
	case "failure-origins", "failure-active", "failure-plan":
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		return a.toolFailurePlan(jobs)
	case "delivery-target", "delivery-publish", "delivery-resume":
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		return a.toolDelivery(jobs)
	case "cleanup":
		a.q = q.Copy().Merge(New("command", "retention-plan"))
		defer func() { a.q = q }()
		targets, err := a.resultRetention(jobs)
		if err != nil {
			return nil, err
		}
		a.q = q.Copy().Merge(New("command", "retention-apply", "targets", targets))
		return a.resultRetention(jobs)
	case "page":
		return toolResultPage(str(q.Get("content")), num(q.Get("offset")), num(q.Get("maximum")), num(q.Get("budget"))), nil
	case "checkpoint-create", "checkpoint-resume", "checkpoint-page", "checkpoint-message", "checkpoint-combine", "checkpoint-collapse", "checkpoint-ack", "checkpoint-prune", "reuse":
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		return a.toolCheckpoints(jobs)
	default:
		return a.savedToolResults(jobs)
	}
}

// BoundedResultText is shared by saved results and context preparation.
func BoundedResultText(s string, resultID any, budget float64) string {
	if float64(len(j.UTF8(s))) <= budget {
		return s
	}
	receipt := "Output could not be saved for retrieval. Inspect the existing action and chat history before continuing."
	if truth(resultID) {
		receipt = "Exact output: " + j.String(resultID) + ". Use read_tool_result to page it."
	}
	return PreviewText(s, math.Max(0, budget-512)) + "\n[Output omitted from model context.] " + receipt + " Do not repeat the action."
}

func ResultRetrievalInstruction(id string) string {
	return "Result compacted. Retrieve the original with read_tool_result(" + string(Encode(New("result_id", id))) + ")."
}

func (a *autonomyRequest) ownedResultMaterialize(jobs *jobStore) (any, error) {
	q := a.q
	root, now := str(q.Get("directory")), num(q.Get("now"))
	last, cleanedBefore := resultCleanup[root]
	a.q = q.Copy().Merge(New("command", "materialize", "cleanupDue", !cleanedBefore || now-last >= 24*60*60*1000))
	defer func() { a.q = q }()
	value, err := a.resultMaterialize(jobs)
	if err == nil && obj(value).Get("cleaned") == true {
		resultCleanup[root] = now
	}
	return value, err
}

func (a *autonomyRequest) materializeResultContext(jobs *jobStore) *Object {
	input := obj(a.q.Get("input"))
	content, budget := str(input.Get("result")), 12000.0
	if input.Get("maxContextBytes") != nil {
		budget = num(input.Get("maxContextBytes"))
	}
	if id := str(input.Get("resultId")); id != "" {
		version := ""
		if input.Has("resultUpdatedAt") {
			version = "; version=" + j.String(input.Get("resultUpdatedAt"))
		}
		return New("contextResult", BoundedResultText(content, id, budget-128)+"\nSaved result: "+id+version+".", "file", nil)
	}
	value, err := a.ownedResultMaterialize(jobs)
	if err != nil {
		return New("contextResult", BoundedResultText(content, nil, budget), "file", nil)
	}
	saved := obj(value)
	if saved.Get("kind") == "inline" {
		return New("contextResult", content, "file", nil)
	}
	record := obj(saved.Get("record")).Copy()
	id := str(record.Get("id"))
	lines := []string{"This tool result was too large to inject safely.", "Stored exactly as result " + id + "."}
	if path := str(record.Get("path")); strings.HasPrefix(path, "@/") {
		lines = append(lines, "File copy: "+path+".")
	}
	expiry := time.UnixMilli(int64(num(record.Get("expiresAt")))).UTC().Format("2006-01-02")
	lines = append(lines, "Retention review: "+expiry+"; retained while the conversation is active.",
		"Use read_tool_result(result_id=\""+id+"\", offset=0, max_chars=16000) to read it in small batches.")
	return New("contextResult", strings.Join(lines, "\n"), "file", record)
}

// PreviewText is shared with context preparation. Keep one byte-boundary rule.
func PreviewText(s string, budget float64) string {
	if math.IsNaN(budget) || budget < 0 {
		return ""
	}
	if float64(len(j.UTF8(s))) <= budget {
		return s
	}
	units := j.CodeUnits(s)
	end := int(math.Min(float64(len(units)), budget))
	for float64(len(j.UTF8(j.FromUnits(units[:end])))) > budget {
		end = int(math.Floor(float64(end) * 0.8))
	}
	if end > 0 && units[end-1] >= 0xd800 && units[end-1] <= 0xdbff {
		end--
	}
	return j.FromUnits(units[:end])
}

// Result pages retain the public code-point offsets and byte budget. Unlike a
// raw-file read, an exhausted result budget may return an empty unfinished page.
func toolResultPage(content string, offset, maximum, budget float64) *Object {
	total := characterCount(content)
	endOffset := math.Min(float64(total), offset+math.Min(16000, maximum))
	startPoint := workflowSliceIndex(int(offset), total)
	endPoint := workflowSliceIndex(int(endOffset), total)
	start, end, bytes, count := len(content), len(content), 0, 0
	for index, point := 0, 0; index < len(content); point++ {
		_, size := wtfRune(content[index:])
		if point == startPoint {
			start, end = index, index
		}
		if point >= startPoint && point < endPoint {
			n := len(j.UTF8(content[index : index+size]))
			if float64(bytes+n) > budget {
				endOffset = offset + float64(count)
				break
			}
			bytes += n
			count++
			end = index + size
		}
		index += size
	}
	var next any
	if endOffset < float64(total) {
		next = endOffset
	}
	return New("text", strings.Clone(content[start:end]), "data", New("offset", offset, "endOffset", endOffset, "totalCharacters", total, "nextOffset", next))
}
