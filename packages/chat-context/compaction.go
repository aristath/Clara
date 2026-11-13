package chatcontext

import (
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// CompactWordThreshold is the minimum source length eligible for summarization.
const CompactWordThreshold = 50

var compactPrefix = pattern(`(?i)^(?:here(?:'s| is) (?:an? |the )?(?:even )?(?:shorter|shortened|compressed|compacted|concise|revised)(?: version| message| text)?|(?:shorter|shortened|compressed|compacted|revised)(?: version| message| text))\s*:\s*`)
var fencedOutput = pattern("(?s)^```(?:text|markdown)?\\s*\\n.*\\n```$")
var unusableOutput = pattern(`(?i)^(?:I (?:can't|cannot|am unable to) (?:shorten|summarize|compress)|here(?:'s| is)|(?:sure|certainly)[!,.:])|\[(?:COMPACTED|TOOL (?:CALL|RESULT) COMPACTED|REASONING COMPACTED)|<clara_[a-z0-9_-]*(?:[\s/>]|$)`)

func CleanCompactOutput(s string) string {
	s = compactPrefix.ReplaceAllString(trim(visibleText(s)), "")
	if fencedOutput.MatchString(s) {
		s = trim(s[strings.IndexByte(s, '\n')+1 : len(s)-4])
	}
	chars := characters(s)
	if len(chars) >= 2 && (chars[0] == "\"" || chars[0] == "“") && (chars[len(chars)-1] == "\"" || chars[len(chars)-1] == "”") {
		s = trim(strings.Join(chars[1:len(chars)-1], ""))
	}
	return s
}

// FinishCompaction applies supplied model outcomes once. Transport retries only
// repeat this pure calculation, never the model calls that supplied the outcomes.
func FinishCompaction(message, settings *Object, now float64, outcomes, prepared []any) *Object {
	segments := prepared
	if segments == nil {
		segments = CompactSegments(message, false)
	} else {
		segments = array(j.Clone(segments))
	}
	methods := []any{}
	transient := false
	at := 0
	for _, v := range segments {
		segment := object(v)
		if segment.Get("type") != "text" {
			continue
		}
		var outcome *Object
		if at < len(outcomes) {
			outcome = object(outcomes[at])
		}
		at++
		method := "original"
		if outcome != nil {
			candidate := CleanCompactOutput(text(outcome.Get("output")))
			original := text(segment.Get("text"))
			if outcome.Get("finish_reason") == "stop" && candidate != "" && float64(len(characters(candidate))) <= float64(len(characters(original)))*0.6 && !unusableOutput.MatchString(candidate) {
				segment.Set("text", candidate)
				method = "subconcious"
			} else if outcome.Get("finish_reason") != "stop" || candidate == "" {
				transient = true
			}
		}
		methods = append(methods, method)
	}
	record := New("version", CompactVersion, "source", CompactSource(message), "recipe", Fingerprint(settings), "messageId", message.Get("id"), "segments", segments, "methods", methods, "createdAt", now)
	if transient {
		record.Set("retryAt", now+300000)
	}
	return record
}

func markerIdentity(s string) string {
	v, err := j.Decode([]byte(s))
	if err == nil {
		p := object(v)
		if p.Get("kind") == "reasoning" {
			return ""
		}
		if id, ok := p.Get("call_id").(string); ok {
			return "call:" + id
		}
		return js(v)
	}
	if m := legacyCallID.FindStringSubmatch(s); m != nil {
		return "call:" + m[1]
	}
	return ""
}

var legacyCallID = pattern(`call_id="([^"]+)"`)

func RefreshSegments(segments []any, message *Object) []any {
	fresh := map[string]any{}
	order := []string{}
	for _, v := range CompactSegments(message, false) {
		s := object(v)
		if s.Get("type") != "marker" {
			continue
		}
		key := markerIdentity(text(s.Get("text")))
		if _, ok := fresh[key]; !ok {
			order = append(order, key)
		}
		fresh[key] = v
	}
	seen := map[string]bool{}
	out := []any{}
	for _, v := range segments {
		s := object(v)
		if s.Get("type") != "marker" {
			out = append(out, v)
			continue
		}
		key := markerIdentity(text(s.Get("text")))
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		if value, ok := fresh[key]; ok {
			out = append(out, value)
		}
	}
	for _, key := range order {
		if key != "" && !seen[key] {
			out = append(out, fresh[key])
		}
	}
	return out
}
func ReadCompactRecord(record, message *Object, recipe any) *Object {
	if !truth(message.Get("id")) || record == nil || record.Get("version") != float64(CompactVersion) || record.Get("source") != CompactSource(message) || record.Get("messageId") != message.Get("id") || (recipe != nil && record.Get("recipe") != recipe) {
		return nil
	}
	segments, ok := record.Get("segments").([]any)
	if !ok {
		return nil
	}
	for _, v := range segments {
		s := object(v)
		_, isText := s.Get("text").(string)
		if (s.Get("type") != "text" && s.Get("type") != "marker") || !isText {
			return nil
		}
	}
	return record.Copy().Merge(New("segments", RefreshSegments(segments, message)))
}
