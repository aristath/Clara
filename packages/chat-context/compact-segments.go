package chatcontext

import (
	conversations "github.com/aristath/go-conversations"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

const CompactVersion = 4
const modelResultBytes = 12000

func parts(message *Object) []any { return array(object(message.Get("content")).Get("parts")) }
func CompactSource(message *Object) string {
	return conversations.MessageContextSource(float64(CompactVersion), message)
}
func Fingerprint(settings *Object) string {
	return hash([]any{settings.Get("model"), settings.Get("prompt")})
}
func RecallText(message *Object) string {
	out := []string{}
	for _, v := range parts(message) {
		p := object(v)
		if p.Get("type") != "text" {
			continue
		}
		s := text(p.Get("text"))
		if message.Get("role") == "assistant" {
			s = visibleText(s)
		}
		out = append(out, s)
	}
	return trim(strings.Join(out, "\n"))
}

func RecallSource(message *Object) string {
	return hash([]any{message.Get("role"), RecallText(message)})
}

func IsContinuation(value string) bool { return continuation.MatchString(trim(value)) }

var unknownJob = pattern(`"outcomeUnknown"\s*:\s*true`)
var cancelledJob = pattern(`"cancelled"\s*:\s*true`)

func resultStatus(p *Object) string {
	s := text(p.Get("result"))
	if unknownJob.MatchString(s) {
		return "unknown"
	}
	if cancelledJob.MatchString(s) {
		return "cancelled"
	}
	if truth(p.Get("isError")) {
		return "failed"
	}
	return "completed"
}
func resultID(messageID any, partID string) string {
	return conversations.MessageToolResultID(messageID, j.UTF8(partID))
}
func previewText(s string, budget float64) string {
	return conversations.PreviewText(s, budget)
}

func ActionSummary(result *Object, messageID any, retain bool) string {
	s := text(result.Get("result"))
	data := New()
	if offset := strings.LastIndex(s, "\n[data]\n"); offset >= 0 {
		v, err := j.Decode([]byte(s[offset+8:]))
		if err == nil && object(v) != nil {
			data = object(v)
		}
	}
	refs := New()
	for _, key := range []string{"id", "path", "asset_id", "result_id", "session_id", "message_id"} {
		v := data.Get(key)
		switch v.(type) {
		case string, float64:
			refs.Set(key, v)
		}
	}
	facts := New("kind", "tool_result", "name", result.Get("name"), "call_id", result.Get("id"), "status", resultStatus(result))
	if len(refs.Keys()) > 0 {
		facts.Set("refs", refs)
	}
	if status := resultStatus(result); status == "failed" || status == "unknown" {
		line := strings.SplitN(s, "\n", 2)[0]
		facts.Set("detail", j.SliceUTF16(line, 0, 400))
	}
	idref := resultID(messageID, text(result.Get("id")))
	reference := New()
	if idref != "" {
		reference.Set("result_id", idref)
	}
	if retain && len(j.UTF8(s)) <= modelResultBytes {
		complete := runtimeJSON(facts.Copy().Merge(reference).Merge(New("result", s)))
		if len(j.UTF8(complete)) <= modelResultBytes {
			return complete
		}
	}
	omitted := facts.Copy().Merge(New("compacted", true)).Merge(reference)
	if idref != "" {
		omitted.Set("instruction", "Result compacted. Retrieve the original with read_tool_result("+js(New("result_id", idref))+").")
	}
	if !retain {
		return runtimeJSON(omitted)
	}
	characters := characters(previewText(s, modelResultBytes))
	low, high := 0, len(characters)
	for low < high {
		middle := (low + high + 1) / 2
		if len(j.UTF8(runtimeJSON(omitted.Copy().Merge(New("result", strings.Join(characters[:middle], "")))))) <= modelResultBytes {
			low = middle
		} else {
			high = middle - 1
		}
	}
	return runtimeJSON(omitted.Merge(New("result", strings.Join(characters[:low], ""))))
}
func characters(s string) []string {
	r := []string{}
	for len(s) > 0 {
		_, n := j.Rune(s)
		r = append(r, s[:n])
		s = s[n:]
	}
	return r
}

var tracePattern = pattern("(?s)<!-- clara-tool-trace:start -->.*?<!-- clara-tool-trace:end -->|\\[calling tools:[^\\]]+\\]")
var traceName = pattern("Tool (?:call|result):\\s*`([^`]+)`")

func CompactSegments(message *Object, retain bool) []any {
	out := []any{}
	push := func(kind, s string) {
		if trim(s) == "" {
			return
		}
		if kind == "text" && len(out) > 0 && object(out[len(out)-1]).Get("type") == "text" {
			last := object(out[len(out)-1])
			last.Set("text", text(last.Get("text"))+s)
		} else {
			out = append(out, New("type", kind, "text", s))
		}
	}
	ps := parts(message)
	marker := func(p *Object) string {
		if p.Get("type") == "tool_result" {
			return ActionSummary(p, message.Get("id"), retain)
		}
		return runtimeJSON(New("kind", "tool_call", "name", p.Get("name"), "call_id", p.Get("id")))
	}
	for _, v := range ps {
		p := object(v)
		switch p.Get("type") {
		case "text":
			s := text(p.Get("text"))
			if message.Get("role") == "assistant" {
				for _, segment := range conversations.ReasoningSegments(s) {
					piece := object(segment)
					if piece.Get("type") != "MESSAGE" {
						continue
					}
					s = text(piece.Get("body"))
					offset := 0
					for _, loc := range tracePattern.FindAllStringIndex(s, -1) {
						push("text", s[offset:loc[0]])
						match := s[loc[0]:loc[1]]
						kind := "tool_call"
						if strings.Contains(match, "Tool result:") {
							kind = "tool_result"
						}
						fact := New("kind", kind)
						if name := traceName.FindStringSubmatch(match); name != nil {
							fact.Set("name", name[1])
						}
						fact.Set("omitted", true)
						push("marker", runtimeJSON(fact))
						offset = loc[1]
					}
					push("text", s[offset:])
				}
			} else {
				push("text", s)
			}
		case "tool_call":
			target := p
			for _, v := range ps {
				other := object(v)
				if other.Get("type") == "tool_result" && other.Get("id") == p.Get("id") {
					target = other
				}
			}
			push("marker", marker(target))
		case "tool_result":
			paired := false
			for _, v := range ps {
				other := object(v)
				if other.Get("type") == "tool_call" && other.Get("id") == p.Get("id") {
					paired = true
					break
				}
			}
			if !paired {
				push("marker", marker(p))
			}
		case "external_context":
			fact := New("kind", "external_context")
			for _, k := range []string{"label", "uri", "source"} {
				if p.Has(k) {
					fact.Set(k, p.Get(k))
				}
			}
			fact.Set("omitted", true)
			push("marker", runtimeJSON(fact))
		default:
			fact := New("kind", "attachment", "type", p.Get("type"))
			if p.Has("assetId") {
				fact.Set("asset_id", p.Get("assetId"))
			}
			if p.Has("filename") {
				fact.Set("filename", p.Get("filename"))
			}
			push("marker", runtimeJSON(fact))
			if p.Get("type") == "audio" && truth(p.Get("transcript")) {
				push("text", text(p.Get("transcript")))
			}
		}
	}
	return out
}
