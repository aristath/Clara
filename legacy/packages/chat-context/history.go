package chatcontext

import (
	"strings"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func recentView(message *Object, retain bool) *Object {
	segments := CompactSegments(message, retain)
	source := parts(message)
	hasMarker, allText := false, true
	var segmentText, sourceText strings.Builder
	for _, v := range segments {
		s := object(v)
		if s.Get("type") == "marker" {
			hasMarker = true
		}
		segmentText.WriteString(text(s.Get("text")))
	}
	for _, v := range source {
		p := object(v)
		if p.Get("type") != "text" {
			allText = false
		} else {
			sourceText.WriteString(text(p.Get("text")))
		}
	}
	if !hasMarker && allText && segmentText.String() == sourceText.String() {
		return New("unchanged", true)
	}
	kept := []any{}
	for _, v := range source {
		p := object(v)
		switch p.Get("type") {
		case "image", "video", "external_context":
			kept = append(kept, v)
		}
	}
	return New("segments", segments, "compacted", !retain && hasMarker, "content", New("version", 2, "parts", kept))
}

// HistoryView retains original visible wording, while activity is a bounded,
// deterministic observation with a reference to the complete saved result.
// It neither consumes prepared summaries nor changes as a message gets older.
func HistoryView(message *Object, resultBytes float64) *Object {
	view := recentView(message, true)
	for _, value := range array(view.Get("segments")) {
		segment := object(value)
		if segment.Get("type") != "marker" {
			continue
		}
		parsed, err := j.Decode([]byte(text(segment.Get("text"))))
		facts := object(parsed)
		if err != nil || facts == nil || facts.Get("kind") != "tool_result" {
			continue
		}
		result := text(facts.Get("result"))
		if float64(len(j.UTF8(result))) <= resultBytes {
			continue
		}
		facts.Set("result", previewText(result, resultBytes))
		facts.Set("compacted", true)
		if id := text(facts.Get("result_id")); id != "" {
			facts.Set("instruction", conversations.ResultRetrievalInstruction(id))
		}
		segment.Set("text", runtimeJSON(facts))
	}
	return view
}
func prose(segments []any) string {
	out := []string{}
	for _, v := range segments {
		s := object(v)
		if s.Get("type") == "text" {
			out = append(out, text(s.Get("text")))
		}
	}
	return strings.Join(out, "\n")
}
