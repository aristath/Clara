package response

import (
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Protocol keeps runtime observations out of prose, and quoted examples out of
// executable XML recovery. The same incremental guard serves both paths.
type Protocol struct {
	pending, code, quote, last, reasoning string
	escaped, lineStart, blockquote        bool
	recovering                            bool
}

var protocolPartial = rx(`(?i)^</?[a-z0-9_-]*$`)
var quotedPartial = rx(`(?i)^<[/a-z0-9_-]*$`)
var runtimePartial = rx(`(?i)^</?clara_[a-z0-9_-]*(?:(?:\s|/)[^>]*)?$`)
var quotedTag = rx(`(?i)^<(tool_call|clara_[a-z0-9_-]*)(?:(?:\s|/)[^>]*)?>`)
var protocolTag = rx(`(?i)^<(/?)(clara_[a-z0-9_-]*|think|analysis)(?:(?:\s|/)[^>]*)?>`)
var quotePrefix = rx(`^(?:\s|\(|\[|\{|:)$`)

func (p *Protocol) Push(s string, final bool) string {
	p.pending += s
	var out strings.Builder
	consume := func(n int, visible bool) {
		value := p.pending[:n]
		if visible {
			out.WriteString(value)
		}
		for _, ch := range value {
			if ch == '\n' {
				p.lineStart, p.blockquote, p.last = true, false, ""
			} else {
				if p.lineStart && j.Trim(string(ch)) != "" {
					p.blockquote, p.lineStart = ch == '>', false
				}
				p.last = string(ch)
			}
		}
		p.pending = p.pending[n:]
	}
	for p.pending != "" {
		value := p.pending
		ch, n := j.Rune(value)
		if p.reasoning != "" {
			closing := "</" + p.reasoning + ">"
			if at := strings.Index(strings.ToLower(value), closing); at >= 0 {
				consume(at+len(closing), true)
				p.reasoning, p.quote = "", ""
				continue
			}
			if at := strings.LastIndex(value, "<"); !final && at >= 0 && strings.HasPrefix(closing, strings.ToLower(value[at:])) {
				consume(at, true)
				break
			}
			consume(len(value), true)
			continue
		}
		if p.escaped {
			p.escaped = false
			consume(n, !p.recovering)
			continue
		}
		if ch == '\\' {
			p.escaped = true
			consume(n, !p.recovering || (p.code == "" && p.quote == ""))
			continue
		}
		if ch == '`' || ch == '~' {
			n := 0
			for n < len(value) && value[n] == byte(ch) {
				n++
			}
			if n == len(value) && !final {
				break
			}
			token := value[:n]
			if p.quote == "" {
				if p.code == "" && (ch == '`' || (p.lineStart && n >= 3)) {
					p.code = token
				} else if token == p.code || (p.lineStart && strings.HasPrefix(token, p.code)) {
					p.code = ""
				}
			}
			consume(n, !p.recovering)
			continue
		}
		if p.code == "" && strings.ContainsRune("\"'“”‘’", ch) {
			if string(ch) == p.quote || (p.quote == "“" && ch == '”') || (p.quote == "‘" && ch == '’') {
				p.quote = ""
			} else if p.quote == "" && (p.last == "" || quotePrefix.MatchString(p.last)) {
				p.quote = string(ch)
			}
			consume(n, !p.recovering)
			continue
		}
		literal := p.code != "" || p.quote != "" || p.blockquote
		if p.quote != "" && ch == '<' {
			if !final && quotedPartial.MatchString(value) {
				break
			}
			if tag := quotedTag.FindStringSubmatch(value); tag != nil {
				end := protocolEnd(value, tag[0], tag[1], final)
				if end < 0 {
					break
				}
				consume(end, !p.recovering)
				continue
			}
		}
		if !literal && ch == '<' {
			if !final && protocolPartial.MatchString(value) {
				break
			}
			if runtimePartial.MatchString(value) {
				if !final {
					break
				}
				consume(len(value), false)
				continue
			}
			if tag := protocolTag.FindStringSubmatch(value); tag != nil {
				name := strings.ToLower(tag[2])
				if strings.HasPrefix(name, "clara_") || p.recovering {
					end := protocolEnd(value, tag[0], tag[2], final)
					if end < 0 {
						break
					}
					consume(end, false)
					continue
				}
				p.reasoning = ""
				if tag[1] == "" {
					p.reasoning = name
				}
				consume(len(tag[0]), true)
				continue
			}
			if p.recovering && strings.HasPrefix(value, "<tool_call>") {
				end := strings.Index(value, "</tool_call>")
				if end < 0 {
					end = len(value)
				} else {
					end += len("</tool_call>")
				}
				consume(end, true)
				continue
			}
		}
		if ch == '\n' && p.code == "" {
			p.quote = ""
		}
		consume(n, !p.recovering || !literal)
	}
	return out.String()
}

func protocolEnd(value, tag, name string, final bool) int {
	if strings.HasPrefix(tag, "</") || strings.HasSuffix(tag, "/>") {
		return len(tag)
	}
	tags := rx(`(?i)<(/?)` + regexp.QuoteMeta(name) + `(?:(?:\s|/)[^>]*)?>`)
	depth := 1
	for _, at := range tags.FindAllStringSubmatchIndex(value[len(tag):], -1) {
		start, end := len(tag)+at[0], len(tag)+at[1]
		if at[3] > at[2] {
			depth--
		} else if !strings.HasSuffix(value[start:end], "/>") {
			depth++
		}
		if depth == 0 {
			return end
		}
	}
	if final {
		return len(value)
	}
	return -1
}

func ExecutableProtocol(s string) string {
	p := Protocol{lineStart: true, recovering: true}
	return p.Push(s, true)
}
