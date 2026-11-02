package response

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"strings"
)

var closeThink = rx(`(?i)</think>`)

type Reasoning struct {
	pending                      string
	thought                      bool
	inline, indentation, escapes int
	fence                        byte
	fenceLength                  int
	lineStart                    bool
}

func (r *Reasoning) advance(s string) {
	for len(s) > 0 {
		ch, n := j.Rune(s)
		s = s[n:]
		if ch == '\n' {
			r.lineStart = true
			r.indentation = 0
		} else if r.lineStart && ch == ' ' {
			r.indentation++
		} else {
			r.lineStart = false
		}
		if ch == '\\' {
			r.escapes++
		} else {
			r.escapes = 0
		}
	}
}
func (r *Reasoning) Push(s string, final bool) []any {
	r.pending += s
	out := []any{}
	emit := func(kind, text string) {
		if text != "" || kind == "flush" {
			out = append(out, New("kind", kind, "text", text))
		}
	}
	for r.pending != "" {
		if r.thought {
			close := closeThink.FindStringIndex(r.pending)
			head, tail := r.pending, ""
			if close != nil {
				head, tail = r.pending[:close[1]], r.pending[close[1]:]
			} else if !final {
				head, tail = splitTail(r.pending, 7)
			}
			emit("hold", head)
			r.advance(head)
			r.pending = tail
			if close == nil && !final {
				break
			}
			emit("flush", "")
			r.thought = false
			continue
		}
		ch := r.pending[0]
		if ch == '`' || ch == '~' {
			length := 1
			for length < len(r.pending) && r.pending[length] == ch {
				length++
			}
			if length == len(r.pending) && !final {
				break
			}
			if r.escapes%2 == 0 {
				atStart := r.lineStart && r.indentation <= 3
				if r.fence != 0 {
					if atStart && ch == r.fence && length >= r.fenceLength {
						r.fence = 0
					}
				} else if r.inline > 0 {
					if ch == '`' && length == r.inline {
						r.inline = 0
					}
				} else if atStart && length >= 3 {
					r.fence = ch
					r.fenceLength = length
				} else if ch == '`' {
					r.inline = length
				}
			}
			token := r.pending[:length]
			emit("text", token)
			r.advance(token)
			r.pending = r.pending[length:]
			continue
		}
		if ch == '<' && r.inline == 0 && r.fence == 0 && r.escapes%2 == 0 {
			lower := strings.ToLower(r.pending)
			if !final && strings.HasPrefix("<think>", lower) {
				break
			}
			if strings.HasPrefix(lower, "<think>") {
				r.thought = true
				emit("hold", r.pending[:7])
				r.advance(r.pending[:7])
				r.pending = r.pending[7:]
				continue
			}
		}
		length := strings.IndexAny(r.pending, "`~<")
		if length < 0 {
			length = len(r.pending)
		}
		if length == 0 {
			length = 1
		}
		token := r.pending[:length]
		emit("text", token)
		r.advance(token)
		r.pending = r.pending[length:]
	}
	if final && r.thought {
		emit("flush", "")
		r.thought = false
	}
	return out
}
func ReasoningState(v *Object) *Reasoning {
	r := &Reasoning{lineStart: true}
	if v == nil {
		return r
	}
	r.pending = text(v.Get("pending"))
	r.thought = truth(v.Get("thought"))
	r.inline = int(num(v.Get("inline")))
	r.indentation = int(num(v.Get("indentation")))
	r.escapes = int(num(v.Get("escapes")))
	r.fence = byte(num(v.Get("fence")))
	r.fenceLength = int(num(v.Get("fenceLength")))
	r.lineStart = truth(v.Get("lineStart"))
	return r
}
func (r *Reasoning) State() *Object {
	return New("pending", r.pending, "thought", r.thought, "inline", r.inline, "indentation", r.indentation, "escapes", r.escapes, "fence", int(r.fence), "fenceLength", r.fenceLength, "lineStart", r.lineStart)
}
func SourceState(v *Object) *Source {
	g := &Source{prefix: true}
	if v != nil {
		g.pending = text(v.Get("pending"))
		g.prefix = truth(v.Get("prefix"))
		g.reasoning = truth(v.Get("reasoning"))
		g.compacted = truth(v.Get("compacted"))
	}
	return g
}
func (g *Source) State() *Object {
	return New("pending", g.pending, "prefix", g.prefix, "reasoning", g.reasoning, "compacted", g.compacted)
}

// The host can split a UTF-16 surrogate pair across chunks. Preserve its code units in held suffixes.
func splitTail(s string, count int) (string, string) {
	units := j.CodeUnits(s)
	if len(units) <= count {
		return "", s
	}
	at := len(units) - count
	return j.FromUnits(units[:at]), j.FromUnits(units[at:])
}

type Wrapper struct{ mode string }

func (w *Wrapper) Push(kind, s string) string {
	if s == "" {
		return ""
	}
	prefix := ""
	if kind == "reasoning" {
		if w.mode != "in-think" {
			prefix = "<think>"
		}
		w.mode = "in-think"
	} else {
		if w.mode == "in-think" {
			prefix = "</think>"
		}
		w.mode = "in-content"
	}
	return prefix + s
}
func (w *Wrapper) Finalize() string {
	old := w.mode
	w.mode = ""
	if old == "in-think" {
		return "</think>"
	}
	return ""
}

var leadingSpace = rx(`^\s*`)
var partialCompacted = rx(`^\[COMPACTED\][ \t]*\r?$`)
var compactedPrefix = rx(`^\[COMPACTED\][ \t]*\r?\n`)
var reasoningCompacted = rx(`^\[REASONING COMPACTED\](?:[ \t\r]*\n|[ \t\r]*$)`)
var reasoningPrefix = rx(`^\[REASONING COMPACTED\][ \t\r]*(?:\n|$)`)
var sourceLine = rx(`^\[clara_source session_id=("(?:[^"\\\r\n]|\\.)*") message_id=\d+\][ \t\r]*$`)

type Source struct {
	pending                      string
	prefix, reasoning, compacted bool
}

func (g *Source) Push(s string, final bool) string {
	g.pending += s
	var output strings.Builder
	for g.pending != "" {
		if !g.prefix {
			output.WriteString(g.pending)
			g.pending = ""
			break
		}
		if g.reasoning {
			if close := closeThink.FindStringIndex(g.pending); close != nil {
				output.WriteString(g.pending[:close[1]])
				g.pending = g.pending[close[1]:]
				g.reasoning = false
				continue
			}
			head, tail := g.pending, ""
			if !final {
				head, tail = splitTail(g.pending, 7)
			}
			output.WriteString(head)
			g.pending = tail
			break
		}
		space := leadingSpace.FindString(g.pending)
		rest := g.pending[len(space):]
		if rest == "" && !final {
			break
		}
		if strings.HasPrefix(strings.ToLower(rest), "<think>") {
			output.WriteString(space + rest[:7])
			g.pending = rest[7:]
			g.reasoning = true
			continue
		}
		if !final && (strings.HasPrefix("<think>", strings.ToLower(rest)) || strings.HasPrefix("[clara_source ", rest) || strings.HasPrefix("[COMPACTED]\n", rest) || strings.HasPrefix("[COMPACTED]\r\n", rest) || partialCompacted.MatchString(rest) || g.compacted && strings.HasPrefix("[REASONING COMPACTED]", rest)) {
			break
		}
		if g.compacted && strings.HasPrefix(rest, "[REASONING COMPACTED]") {
			if !final && !strings.Contains(rest, "\n") {
				break
			}
			if reasoningCompacted.MatchString(rest) {
				g.pending = reasoningPrefix.ReplaceAllString(rest, "")
				continue
			}
		}
		compacted := compactedPrefix.FindString(rest)
		source := rest[len(compacted):]
		if !final && compacted != "" && strings.HasPrefix("[clara_source ", source) {
			break
		}
		if strings.HasPrefix(source, "[clara_source ") {
			newline := strings.IndexByte(source, '\n')
			if newline < 0 && !final {
				break
			}
			line := source
			if newline >= 0 {
				line = source[:newline]
			}
			if match := sourceLine.FindStringSubmatch(line); match != nil {
				if _, err := j.Decode([]byte(match[1])); err == nil {
					g.compacted = g.compacted || compacted != ""
					g.pending = ""
					if newline >= 0 {
						g.pending = source[newline+1:]
					}
					continue
				}
			}
		}
		g.prefix = false
	}
	return output.String()
}
