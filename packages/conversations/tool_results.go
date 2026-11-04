package conversations

import (
	"fmt"
	"math"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func (a *autonomyRequest) toolResults(jobs *jobStore) (any, error) {
	q := a.q
	switch str(q.Get("command")) {
	case "page":
		return toolResultPage(str(q.Get("content")), num(q.Get("offset")), num(q.Get("maximum")), num(q.Get("budget"))), nil
	case "checkpoint-create", "checkpoint-resume", "checkpoint-page", "checkpoint-message", "checkpoint-combine", "checkpoint-ack", "checkpoint-prune", "reuse":
		if jobs == nil {
			return nil, fmt.Errorf("Tool result job owner is required")
		}
		return a.toolCheckpoints(jobs)
	default:
		return a.savedToolResults(jobs)
	}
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
