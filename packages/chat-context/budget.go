package chatcontext

import (
	"fmt"
	"math"
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

var ordinaryWord = regexp.MustCompile(`^[A-Za-z]+(?:['-][A-Za-z]+)?[.,!?]?$`)

const maxOutputTokens = 32768

func whitespace(r rune) bool {
	return strings.ContainsRune("\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff", r)
}
func textTokens(s string, safety bool) float64 {
	if !safety {
		ascii, other := 0, 0
		for len(s) > 0 {
			r, n := j.Rune(s)
			s = s[n:]
			if r <= 127 {
				ascii++
			} else if r <= 0x7ff {
				other += 2
			} else if r <= 0xffff {
				other += 3
			} else {
				other += 4
			}
		}
		return math.Ceil(float64(ascii)/4) + math.Ceil(float64(other)/2)
	}
	var tokens float64
	for len(s) > 0 {
		r, _ := j.Rune(s)
		space := whitespace(r)
		end := 0
		for end < len(s) {
			r, n := j.Rune(s[end:])
			if whitespace(r) != space {
				break
			}
			end += n
		}
		part := s[:end]
		s = s[end:]
		bytes := len(j.UTF8(part))
		if bytes != len(j.CodeUnits(part)) {
			tokens += float64(bytes)
		} else if space || len(part) <= 32 && ordinaryWord.MatchString(part) {
			tokens += math.Ceil(float64(bytes) / 3)
		} else {
			tokens += float64(bytes)
		}
	}
	return tokens
}
func structuredTokens(v any, safety bool) float64 { return math.Ceil(textTokens(js(v), safety) * 1.5) }

// Estimate uses the predecessor's byte heuristics, including native reasoning and media.
func Estimate(messages, tools []any, mode string) float64 {
	safety := mode == "safety"
	protocol, image, video, audio, tool := float64(8), float64(8192), float64(32768), float64(16000), float64(16)
	if safety {
		protocol = 64
		image = 32768
		video = 65536
		audio = 64000
		tool = 64
	}
	var total float64
	for _, v := range messages {
		m := object(v)
		total += protocol + textTokens(reasoning(m), safety)
		if content, ok := m.Get("content").(string); ok {
			total += textTokens(content, safety)
		} else {
			for _, v := range array(m.Get("content")) {
				p := object(v)
				if s, ok := p.Get("text").(string); ok {
					total += textTokens(s, safety)
				} else if p.Has("image_url") {
					total += image
				} else if p.Has("video_url") {
					total += video
				} else if p.Has("input_audio") {
					total += audio
				}
			}
		}
		if mode != "messages" {
			if m.Get("role") == "assistant" && truth(m.Get("tool_calls")) {
				total += tool + structuredTokens(m.Get("tool_calls"), safety)
			}
			if m.Get("role") == "tool" {
				total += tool
			}
		}
	}
	if mode != "messages" && len(tools) > 0 {
		total += float64(len(tools))*tool + structuredTokens(tools, safety)
	}
	return math.Ceil(total)
}
func Margin(window float64) float64 { return math.Max(2048, math.Ceil(window*0.05)) }
func Window(configured, discovered any) any {
	a, b := number(configured), number(discovered)
	hasA, hasB := finite(a) && a > 0, finite(b) && b > 0
	a, b = math.Floor(a), math.Floor(b)
	if hasA && hasB && a != 0 && b != 0 {
		return math.Min(a, b)
	}
	if hasA {
		return a
	}
	if hasB {
		return b
	}
	return nil
}

// PlanningWindow retains the existing budget when model metadata is unavailable.
func PlanningWindow(configured, discovered any) float64 {
	if value := Window(configured, discovered); value != nil {
		return number(value)
	}
	return 16384
}

func Reserve(windowValue any, requested any) float64 {
	window := number(windowValue)
	value := number(requested)
	if !finite(value) {
		value = maxOutputTokens
	}
	return math.Max(256, math.Min(value, math.Min(maxOutputTokens, math.Floor(window/4))))
}
func Breakdown(messages, tools []any) *Object {
	instructions, requests, observations := []any{}, []any{}, []any{}
	for _, v := range messages {
		m := object(v)
		role := text(m.Get("role"))
		if (role == "system" || role == "developer") && !RuntimeObservation(m) {
			instructions = append(instructions, v)
		}
		if role == "user" && !RuntimeObservation(m) {
			requests = append(requests, v)
		}
		if RuntimeObservation(m) || (role != "system" && role != "developer" && role != "user") {
			observations = append(observations, v)
		}
	}
	return New("instructions", Estimate(instructions, nil, "safety"), "tools", Estimate(nil, tools, "safety"), "requests", Estimate(requests, nil, "safety"), "observations", Estimate(observations, nil, "safety"), "total", Estimate(messages, tools, "safety"))
}
func AssertBudget(messages, tools []any, window, reserved float64) error {
	c := Breakdown(messages, tools)
	available := window - Margin(window) - reserved
	if number(c.Get("total")) >= available {
		return fmt.Errorf("Model context budget exceeded: %s safety-estimated input tokens, %s available after reserving %s response tokens. Components: instructions=%s, tools=%s, requests=%s, observations=%s. Read saved result references or reduce the oversized input.", numberText(number(c.Get("total"))), numberText(available), numberText(reserved), numberText(number(c.Get("instructions"))), numberText(number(c.Get("tools"))), numberText(number(c.Get("requests"))), numberText(number(c.Get("observations"))))
	}
	return nil
}

var contextErrors = []*regexp.Regexp{
	regexp.MustCompile(`(?i)context[_ ]length[_ ]exceed`), regexp.MustCompile(`(?i)maximum context (?:length|window)`), regexp.MustCompile(`(?i)context (?:length|window).{0,40}(?:exceed|limit|too (?:large|long))`), regexp.MustCompile(`(?i)(?:prompt|input|request).{0,40}too (?:large|long)`), regexp.MustCompile(`(?i)(?:prompt|input).{0,40}(?:length|tokens?).{0,40}exceed`), regexp.MustCompile(`(?i)too many tokens`), regexp.MustCompile(`(?i)token limit`), regexp.MustCompile(`(?i)max(?:imum)? sequence length`),
}

func ContextSizeError(s string) bool {
	for _, r := range contextErrors {
		if r.MatchString(s) {
			return true
		}
	}
	return false
}
