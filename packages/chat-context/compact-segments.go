package chatcontext

import (
	conversations "github.com/aristath/go-conversations"
	"math"
	"net/url"
	"regexp"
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

var acceptedJobPattern = pattern(`"job_id"\s*:\s*"([^"]+)"`)
var unknownJob = pattern(`^Background job \S+ unknown\.|"outcomeUnknown"\s*:\s*true`)
var cancelledJob = pattern(`^Background job \S+ cancelled\.`)

func acceptedJob(s string) string {
	if !strings.HasPrefix(s, "Tool job accepted.") {
		return ""
	}
	m := acceptedJobPattern.FindStringSubmatch(s)
	if m != nil {
		return m[1]
	}
	return ""
}
func resultStatus(p *Object) string {
	s := text(p.Get("result"))
	if acceptedJob(s) != "" {
		return "pending"
	}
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
func shortcodeOrigin(result *Object, parts []any) *Object {
	seen := map[*Object]bool{}
	for result != nil && !seen[result] {
		seen[result] = true
		id := result.Get("id")
		if receipt := object(result.Get("shortcode")); receipt.Has("callId") {
			id = receipt.Get("callId")
		}
		for _, v := range parts {
			p := object(v)
			if p.Get("type") == "tool_call" && truth(p.Get("shortcode")) && p.Get("id") == id {
				return p
			}
		}
		resultID := text(result.Get("id"))
		if !strings.HasPrefix(resultID, "job-result:") {
			return nil
		}
		job := strings.TrimPrefix(resultID, "job-result:")
		result = nil
		for _, v := range parts {
			p := object(v)
			if p.Get("type") == "tool_result" && acceptedJob(text(p.Get("result"))) == job {
				result = p
				break
			}
		}
	}
	// A damaged cycle must not prevent healthy history from being projected.
	return nil
}

func shortcodeReceipt(result *Object, parts []any) *Object {
	if receipt := object(result.Get("shortcode")); receipt != nil {
		return receipt
	}
	call := shortcodeOrigin(result, parts)
	if call == nil {
		return nil
	}
	sc := object(call.Get("shortcode"))
	job := acceptedJob(text(result.Get("result")))
	if job == "" && strings.HasPrefix(text(result.Get("id")), "job-result:") {
		job = strings.TrimPrefix(text(result.Get("id")), "job-result:")
	}
	receipt := New("name", sc.Get("name"), "callId", call.Get("id"), "status", resultStatus(result))
	if job != "" {
		receipt.Set("jobId", job)
	}
	return receipt
}
func inlineAction(call *Object, parts []any) *Object {
	sc := object(call.Get("shortcode"))
	raw := text(sc.Get("raw"))
	quote := byte(0)
	end := -1
	for i := 1; i < len(raw); i++ {
		ch := raw[i]
		if quote != 0 {
			if ch == quote {
				quote = 0
			}
		} else if ch == '"' || ch == '\'' {
			quote = ch
		} else if ch == '>' {
			end = i
			break
		}
	}
	body := ""
	if end >= 0 {
		body = raw[end+1:]
		close := pattern(`(?i)</` + regexp.QuoteMeta(text(sc.Get("name"))) + `\s*>?$`)
		body = close.ReplaceAllString(body, "")
	}
	var spoken strings.Builder
	for _, v := range parts {
		p := object(v)
		if p.Get("type") == "text" {
			spoken.WriteString(text(p.Get("text")))
		}
	}
	visible := body != "" && strings.Contains(spoken.String(), body)
	if sc.Has("visible") {
		visible = truth(sc.Get("visible"))
	}
	r := New("kind", "inline_action", "name", sc.Get("name"), "call_id", call.Get("id"))
	if visible {
		r.Set("content_ref", call.Get("id"))
	} else {
		r.Set("expression", raw)
	}
	r.Set("revision", sc.Get("revision"))
	if len(array(sc.Get("notes"))) > 0 {
		r.Set("recovery", sc.Get("notes"))
	}
	return r
}
func encodeURIComponent(s string) string {
	r := url.QueryEscape(j.UTF8(s))
	r = strings.ReplaceAll(r, "+", "%20")
	return strings.NewReplacer("%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*", "%7E", "~").Replace(r)
}
func resultID(messageID any, partID string) string {
	if !j.SafeInteger(messageID) || number(messageID) <= 0 {
		return ""
	}
	return "message:" + j.String(messageID) + ":result:" + encodeURIComponent(partID)
}
func previewText(s string, budget float64) string {
	if math.IsNaN(budget) || budget < 0 {
		return ""
	}
	if float64(len(j.UTF8(s))) <= budget {
		return s
	}
	units := j.CodeUnits(s)
	end := int(math.Min(float64(len(units)), budget))
	if end < 0 {
		end = 0
	}
	for float64(len(j.UTF8(j.FromUnits(units[:end])))) > budget {
		end = int(math.Floor(float64(end) * 0.8))
	}
	if end > 0 && units[end-1] >= 0xd800 && units[end-1] <= 0xdbff {
		end--
	}
	return j.FromUnits(units[:end])
}
func ActionSummary(result *Object, parts []any, messageID any, retain bool) string {
	receipt := shortcodeReceipt(result, parts)
	call := shortcodeOrigin(result, parts)
	if call == nil {
		for _, v := range parts {
			p := object(v)
			if p.Get("type") == "tool_call" && p.Get("id") == result.Get("id") {
				call = p
				break
			}
		}
	}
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
	job := text(receipt.Get("jobId"))
	if !receipt.Has("jobId") {
		job = acceptedJob(s)
	}
	status := text(receipt.Get("status"))
	if !receipt.Has("status") {
		status = resultStatus(result)
	}
	kind, name, id := "tool_result", result.Get("name"), result.Get("id")
	if receipt != nil {
		kind = "inline_action_result"
		name = receipt.Get("name")
		id = receipt.Get("callId")
	}
	facts := New("kind", kind, "name", name, "call_id", id, "status", status)
	if call.Get("type") == "tool_call" && truth(call.Get("shortcode")) {
		action := inlineAction(call, parts)
		for _, key := range []string{"expression", "content_ref"} {
			if truth(action.Get(key)) {
				facts.Set(key, action.Get(key))
			}
		}
	}
	if job != "" {
		facts.Set("job_id", job)
	}
	if len(refs.Keys()) > 0 {
		facts.Set("refs", refs)
	}
	if status == "failed" || status == "unknown" {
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
			return ActionSummary(p, ps, message.Get("id"), retain)
		}
		if truth(p.Get("shortcode")) {
			return runtimeJSON(inlineAction(p, ps))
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
				if other.Get("type") == "tool_result" && (other.Get("id") == p.Get("id") || object(other.Get("shortcode")).Get("callId") == p.Get("id")) {
					target = other
				}
			}
			push("marker", marker(target))
		case "tool_result":
			paired := false
			for _, v := range ps {
				other := object(v)
				if other.Get("type") == "tool_call" && (other.Get("id") == p.Get("id") || object(p.Get("shortcode")).Get("callId") == other.Get("id")) {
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
