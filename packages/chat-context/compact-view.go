package chatcontext

import (
	"sort"
	"strings"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func canonical(v any) any {
	switch x := v.(type) {
	case *Object:
		r := New()
		keys := x.Keys()
		sort.Strings(keys)
		for _, k := range keys {
			r.Set(k, canonical(x.Get(k)))
		}
		return r
	case []any:
		r := []any{}
		for _, v := range x {
			r = append(r, canonical(v))
		}
		return r
	}
	return v
}
func operation(call *Object) string {
	v := call.Get("args")
	if s, ok := v.(string); ok {
		parsed, err := j.Decode([]byte(s))
		if err != nil {
			return ""
		}
		v = parsed
	}
	args := object(v)
	if args == nil || len(args.Keys()) == 0 {
		return ""
	}
	return text(call.Get("name")) + ":" + js(canonical(args))
}
func preExecutionRejection(call *Object, s string) bool {
	name := text(call.Get("name"))
	if s == "Error: Unknown or unavailable tool "+name || strings.HasPrefix(s, "Error: Tool \""+name+"\" is denied for ") {
		return true
	}
	return false
}

func ResolvedFailures(messages []any) map[string]bool {
	resolved := map[string]bool{}
	rejected := map[string][]string{}
	for _, v := range messages {
		m := object(v)
		ps := parts(m)
		if m.Get("role") == "user" {
			var prose strings.Builder
			for _, v := range ps {
				p := object(v)
				if p.Get("type") == "text" {
					prose.WriteString(text(p.Get("text")))
				}
			}
			if !IsContinuation(prose.String()) {
				rejected = map[string][]string{}
			}
		}
		for _, v := range ps {
			result := object(v)
			if result.Get("type") != "tool_result" {
				continue
			}
			var call *Object
			for _, v := range ps {
				p := object(v)
				if p.Get("type") == "tool_call" && p.Get("id") == result.Get("id") {
					call = p
					break
				}
			}
			if call == nil {
				continue
			}
			key := operation(call)
			if key == "" {
				continue
			}
			status := resultStatus(result)
			if status == "failed" && preExecutionRejection(call, text(result.Get("result"))) {
				rejected[key] = append(rejected[key], text(result.Get("id")))
			} else if status == "completed" {
				for _, id := range rejected[key] {
					resolved[id] = true
				}
			}
		}
	}
	return resolved
}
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
func withoutResolved(segments []any, resolved map[string]bool) []any {
	out := []any{}
	for _, v := range segments {
		s := object(v)
		if s.Get("type") == "marker" {
			p, err := j.Decode([]byte(text(s.Get("text"))))
			if err == nil && resolved[text(object(p).Get("call_id"))] {
				continue
			}
		}
		out = append(out, v)
	}
	return out
}

// CompactViews consumes snapshots supplied by the conversation owner. Word counts
// come from the host's existing ICU segmenter so language boundaries stay exact.
func CompactViews(messages, records, wordCounts []any, recent float64, recipe any) []any {
	resolved := ResolvedFailures(messages)
	out := []any{}
	for index, v := range messages {
		m := object(v)
		if float64(index) >= float64(len(messages))-recent {
			out = append(out, recentView(m, true))
			continue
		}
		original := CompactSegments(m, false)
		var record *Object
		if index < len(wordCounts) && number(wordCounts[index]) >= compactWordThreshold && index < len(records) {
			record = ReadCompactRecord(object(records[index]), m, recipe)
		}
		if record == nil || prose(array(record.Get("segments"))) == prose(original) {
			view := recentView(m, false)
			if view.Has("segments") {
				view.Set("segments", withoutResolved(array(view.Get("segments")), resolved))
			}
			out = append(out, view)
			continue
		}
		segments := withoutResolved(array(record.Get("segments")), resolved)
		out = append(out, New("segments", segments, "compacted", true, "content", prose(segments)))
	}
	return out
}
