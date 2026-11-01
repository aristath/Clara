package shortcodes

import (
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

var entityPattern = foldPattern(`(?i)&(?:quot|apos|lt|gt|amp);|&#(\d+);|&#x([a-f0-9]+);`)

func decodeEntities(s string) string {
	return entityPattern.ReplaceAllStringFunc(s, func(match string) string {
		lower := strings.ToLower(match)
		switch lower {
		case "&quot;":
			return "\""
		case "&apos;":
			return "'"
		case "&lt;":
			return "<"
		case "&gt;":
			return ">"
		case "&amp;":
			return "&"
		}
		digits, base := match[2:len(match)-1], 10
		if strings.HasPrefix(lower, "&#x") {
			digits, base = match[3:len(match)-1], 16
		}
		code, err := strconv.ParseInt(digits, base, 32)
		if err != nil || code <= 0 || code > 0x10ffff {
			return match
		}
		return string(j.AppendRune(nil, rune(code)))
	})
}
func surrogatePair(a, b string) rune {
	if len(a) >= 3 && len(b) >= 3 {
		high, _ := j.Rune(a[len(a)-3:])
		low, _ := j.Rune(b)
		if high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff {
			return utf16.DecodeRune(high, low)
		}
	}
	return 0
}
func jsConcat(a, b string) string {
	if pair := surrogatePair(a, b); pair != 0 {
		return a[:len(a)-3] + string(pair) + b[3:]
	}
	return a + b
}
func units(s string) int {
	n := 0
	for len(s) > 0 {
		r, size := j.Rune(s)
		s = s[size:]
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}
func boundary(s string) bool {
	if s == "" {
		return true
	}
	r, _ := j.Rune(s)
	return blank(r) || r == '/' || r == '>'
}
func white(s string) bool    { return j.Trim(s) == "" }
func slashEnd(s string) bool { return strings.HasSuffix(j.Trim(s), "/") }

func asciiLetter(ch byte) bool { return ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' }
func tag(s string) []int {
	if len(s) < 2 || s[0] != '<' {
		return nil
	}
	start := 1
	if s[start] == '/' {
		start++
	}
	if start >= len(s) || !asciiLetter(s[start]) {
		return nil
	}
	end := start + 1
	for end < len(s) && (asciiLetter(s[end]) || s[end] >= '0' && s[end] <= '9' || s[end] == '_' || s[end] == '-') {
		end++
	}
	if !boundary(s[end:]) {
		return nil
	}
	return []int{0, end, 1, start, start, end}
}
func runtimeBlockLength(s, name string, closing bool) int {
	end := strings.IndexByte(s, '>')
	if end < 0 {
		return -1
	}
	if closing || slashEnd(s[:end]) {
		return end + 1
	}
	pattern := foldPattern(`(?i)<(/?)` + regexp.QuoteMeta(asciiLower(name)))
	depth := 1
	start := end + 1
	for start < len(s) {
		m := pattern.FindStringSubmatchIndex(s[start:])
		if m == nil {
			return -1
		}
		at := start + m[0]
		after := start + m[1]
		if !boundary(s[after:]) {
			start = after
			continue
		}
		finish := strings.IndexByte(s[after:], '>')
		if finish < 0 {
			return -1
		}
		finish += after
		if m[2] != m[3] {
			depth--
		} else if !slashEnd(s[at:finish]) {
			depth++
		}
		if depth == 0 {
			return finish + 1
		}
		start = finish + 1
	}
	return -1
}

var observation = foldPattern(`(?i)<(/?)(clara_[a-z0-9_-]*)`)

func WithoutRuntimeObservations(s string) string {
	var out strings.Builder
	for s != "" {
		m := observation.FindStringSubmatchIndex(s)
		if m == nil {
			break
		}
		if !boundary(s[m[1]:]) {
			out.WriteString(s[:m[1]])
			s = s[m[1]:]
			continue
		}
		out.WriteString(s[:m[0]])
		name := s[m[4]:m[5]]
		closing := m[2] != m[3]
		s = s[m[0]:]
		length := runtimeBlockLength(s, name, closing)
		if length < 0 {
			s = ""
		} else {
			s = s[length:]
		}
	}
	out.WriteString(s)
	return out.String()
}

type Parser struct {
	input                                                      strings.Builder
	consumed                                                   int
	closer                                                     bodyCloser
	buffer, quote, code                                        string
	lineContent, lineNonblank, lineBlockquote, lineAllowsQuote bool
	offset                                                     int
	fenced, reasoning, escaped, stopped                        bool
	emptyClosers                                               map[string]bool
	recipes                                                    map[string]*Object
	display, source                                            strings.Builder
	events                                                     []any
}

func NewParser(snapshots []any) *Parser {
	p := &Parser{emptyClosers: map[string]bool{}, recipes: map[string]*Object{}}
	for _, v := range snapshots {
		s := object(v)
		recipe := object(s.Get("recipe"))
		if truth(recipe.Get("enabled")) {
			p.recipes[text(recipe.Get("name"))] = s
		}
	}
	return p
}
func (p *Parser) Push(s string) (*Object, error) {
	if p.stopped {
		return nil, fmt.Errorf("Shortcode parser already finished")
	}
	p.start()
	p.appendInput(s)
	p.drain(false, true)
	p.flush()
	return p.result(), nil
}
func (p *Parser) Finish(normal bool) *Object {
	p.start()
	if !p.stopped {
		p.drain(true, normal)
		if p.buffer != "" {
			p.output(p.buffer)
		}
		p.stopped = true
		p.flush()
	}
	return p.result()
}
func (p *Parser) start()          { p.events = []any{}; p.source.Reset() }
func (p *Parser) result() *Object { return j.New("events", p.events, "source", p.source.String()) }
func (p *Parser) flush() {
	if p.display.Len() > 0 {
		p.events = append(p.events, j.New("type", "text", "text", p.display.String()))
		p.display.Reset()
	}
}
func (p *Parser) consume(bytes int) {
	p.offset += units(p.buffer[:bytes])
	p.buffer = p.buffer[bytes:]
	p.consumed += bytes
}
func (p *Parser) replaceInput(s string) {
	p.input.Reset()
	p.input.WriteString(s)
	p.consumed = 0
	p.buffer = p.input.String()
}
func (p *Parser) appendInput(s string) {
	if p.buffer == "" {
		p.replaceInput(s)
		return
	}
	if pair := surrogatePair(p.buffer, s); pair != 0 {
		p.replaceInput(p.buffer[:len(p.buffer)-3] + string(pair) + s[3:])
		return
	}
	p.input.WriteString(s)
	p.buffer = p.input.String()[p.consumed:]
}
func (p *Parser) outputPrefix(count int) {
	prefix := j.SliceUTF16(p.buffer, 0, count)
	if !strings.HasPrefix(p.buffer, prefix) {
		// A JavaScript slice may split a surrogate pair. Keep its other half as
		// input instead of slicing through the UTF8 encoding of the whole rune.
		p.replaceInput(prefix + j.SliceUTF16(p.buffer, count, units(p.buffer)))
	}
	p.output(prefix)
}
func (p *Parser) output(s string) {
	if s == "" {
		return
	}
	p.source.WriteString(s)
	p.display.WriteString(s)
	p.updateLine(s)
	p.consume(len(s))
}
func (p *Parser) updateLine(s string) {
	for len(s) > 0 {
		ch, size := j.Rune(s)
		s = s[size:]
		if ch == '\n' {
			p.lineContent = false
			p.lineNonblank = false
			p.lineBlockquote = false
			p.lineAllowsQuote = false
			continue
		}
		if !p.lineNonblank && !blank(ch) {
			p.lineNonblank = true
			p.lineBlockquote = ch == '>'
		}
		p.lineContent = true
		p.lineAllowsQuote = blank(ch) || strings.ContainsRune("([{:", ch)
	}
}

var reasoningClose = foldPattern(`(?i)</(?:think|analysis)[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]*>`)
var marker = foldPattern(`(?i)^\[(?:shortcode[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]|tool (?:call|result) compacted|reasoning compacted|clara_source[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]|compacted\]|<[a-z][a-z0-9_-]*>[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]+(?:✓|pending|failed|unknown|cancelled))`)
var markerPartial = foldPattern(`(?i)^\[<[a-z0-9_-]*(?:>[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]*(?:[a-z]*|✓)?)?$`)
var incompleteTag = foldPattern(`(?i)^</?[a-z0-9_-]*$`)
var attributePattern = foldPattern(`(?i)([a-z_][\w-]*)[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]*(?:=[\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}]*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\t-\r \p{Zs}\x{2028}\x{2029}\x{feff}>]+)))?`)

func (p *Parser) drain(final, execute bool) {
	for p.buffer != "" {
		s := p.buffer
		ch, size := j.Rune(s)
		if p.reasoning {
			if close := reasoningClose.FindStringIndex(s); close != nil {
				p.output(s[:close[1]])
				p.reasoning = false
				p.quote = ""
				p.code = ""
				p.escaped = false
				continue
			}
			if final {
				p.output(s)
				continue
			}
			if units(s) > 16 {
				p.outputPrefix(units(s) - 16)
			}
			return
		}
		if !p.escaped {
			end := 0
			for end < len(s) {
				ch, size := j.Rune(s[end:])
				if strings.ContainsRune("\\`~\"“”'‘’[<\n", ch) {
					break
				}
				end += size
			}
			if end > 0 {
				p.output(s[:end])
				continue
			}
		}
		if p.escaped {
			p.escaped = false
			p.output(s[:size])
			continue
		}
		if ch == '\\' {
			p.escaped = true
			p.output(s[:size])
			continue
		}
		if ch == '`' || ch == '~' {
			end := 0
			for end < len(s) && s[end] == s[0] {
				end++
			}
			token := s[:end]
			if end == len(s) && !final {
				return
			}
			if p.code == "" && (ch == '`' || !p.lineNonblank && len(token) >= 3) {
				p.code = token
				p.fenced = len(token) >= 3 && !p.lineNonblank
			} else if p.code != "" && token[0] == p.code[0] && ((p.fenced && !p.lineNonblank && len(token) >= len(p.code)) || (!p.fenced && len(token) == len(p.code))) {
				p.code = ""
			}
			p.output(token)
			continue
		}
		if p.code != "" || p.lineBlockquote || ch == '>' && !p.lineNonblank {
			p.output(s[:size])
			continue
		}
		if strings.ContainsRune("\"“”'‘’", ch) {
			c := s[:size]
			if p.quote != "" && (c == p.quote || p.quote == "“" && c == "”" || p.quote == "‘" && c == "’") {
				p.quote = ""
			} else if p.quote == "" && (!p.lineContent || p.lineAllowsQuote) {
				p.quote = c
			}
			p.output(c)
			continue
		}
		if p.quote == "" && ch == '[' {
			prefixes := []string{"[SHORTCODE ", "[TOOL CALL COMPACTED", "[TOOL RESULT COMPACTED", "[REASONING COMPACTED", "[clara_source ", "[COMPACTED]"}
			partial := markerPartial.MatchString(s)
			for _, prefix := range prefixes {
				partial = partial || strings.HasPrefix(prefix, s)
			}
			if !final && partial {
				return
			}
			if marker.MatchString(s) {
				end := strings.IndexByte(s, ']')
				if end < 0 && !final {
					return
				}
				if end < 0 {
					end = len(s) - 1
				}
				p.consume(end + 1)
				continue
			}
		}
		if ch == '\n' {
			p.quote = ""
		}
		if ch != '<' || p.quote != "" {
			p.output(s[:size])
			continue
		}
		m := tag(s)
		if m == nil {
			if !final && incompleteTag.MatchString(s) {
				return
			}
			p.output(s[:size])
			continue
		}
		if m[1] == len(s) && !final {
			return
		}
		name := strings.ToLower(s[m[4]:m[5]])
		closing := m[2] != m[3]
		if name == "think" || name == "analysis" {
			end := strings.IndexByte(s, '>')
			if end < 0 {
				if !final {
					return
				}
				p.output(s)
				continue
			}
			p.reasoning = !closing
			p.output(s[:end+1])
			continue
		}
		if strings.HasPrefix(name, "clara_") {
			length := runtimeBlockLength(s, name, closing)
			if length < 0 && !final {
				return
			}
			if length < 0 {
				length = len(s)
			}
			p.consume(length)
			continue
		}
		snapshot := p.recipes[name]
		if snapshot == nil || p.reasoning {
			p.output(s[:size])
			continue
		}
		if closing {
			end := strings.IndexByte(s, '>')
			if end < 0 && !final {
				return
			}
			if end < 0 {
				end = len(s) - 1
			}
			if p.emptyClosers[name] {
				delete(p.emptyClosers, name)
				p.consume(end + 1)
			} else {
				p.output(s[:end+1])
			}
			continue
		}
		end := -1
		quote := byte(0)
		for i := m[1]; i < len(s); i++ {
			if quote != 0 {
				if s[i] == quote {
					quote = 0
				}
			} else if s[i] == '"' || s[i] == '\'' {
				quote = s[i]
			} else if s[i] == '>' {
				end = i
				break
			}
		}
		if end < 0 && !final {
			return
		}
		attributesEnd := end
		if attributesEnd < 0 {
			attributesEnd = len(s)
		}
		attrs := s[m[1]:attributesEnd]
		if slashEnd(attrs) {
			attrs = strings.TrimSuffix(strings.TrimRightFunc(attrs, blank), "/")
		}
		attributes := j.New()
		notes := []any{}
		cursor := 0
		for _, a := range attributePattern.FindAllStringSubmatchIndex(attrs, -1) {
			if !white(attrs[cursor:a[0]]) {
				notes = append(notes, "Ignored malformed property syntax; defaults retained")
			}
			raw := "true"
			for _, group := range []int{4, 6, 8} {
				if a[group] >= 0 {
					raw = attrs[a[group]:a[group+1]]
					break
				}
			}
			attributes.Set(attrs[a[2]:a[3]], decodeEntities(raw))
			cursor = a[1]
		}
		if !white(attrs[cursor:]) {
			notes = append(notes, "Ignored incomplete property syntax; defaults retained")
		}
		if end < 0 {
			notes = append(notes, "Recovered missing opening delimiter")
		}
		length := end + 1
		if end < 0 {
			length = len(s)
		}
		content := ""
		selfClosing := end >= 0 && slashEnd(s[:end])
		recipe := object(snapshot.Get("recipe"))
		if truth(recipe.Get("has_content")) && !selfClosing && end >= 0 {
			close := p.closer.find(s[end+1:], name, p.offset, final)
			if close == nil && !final {
				return
			}
			if close == nil {
				content = s[end+1:]
				length = len(s)
				notes = append(notes, "Recovered missing closing element at end of generation")
			} else {
				content = s[end+1 : end+1+close[0]]
				length = end + 1 + close[1]
			}
		}
		if !truth(recipe.Get("has_content")) && !selfClosing && end >= 0 {
			p.emptyClosers[name] = true
		}
		resolved := ResolveProperties(recipe, attributes)
		notes = append(notes, array(resolved.Get("notes"))...)
		invocation := snapshot.Copy().Merge(j.New("raw", s[:length], "content", decodeEntities(content), "props", resolved.Get("props"), "notes", notes, "offset", p.offset))
		if hasObservation(content) {
			invocation.Set("error", "Runtime observations cannot be used as an inline action body. Write a fresh action.")
		} else {
			required := recipe.Get("content_required")
			if required == nil {
				required = recipe.Get("has_content")
			}
			if truth(required) && white(content) {
				invocation.Set("error", "Content is missing; supply the text inside the element. No content was invented.")
			}
		}
		p.source.WriteString(text(invocation.Get("raw")))
		p.consume(length)
		p.flush()
		if execute {
			p.events = append(p.events, j.New("type", "invoke", "value", invocation))
		}
		if truth(recipe.Get("show_content")) && !truth(object(resolved.Get("props")).Get(text(recipe.Get("hide_content_prop")))) && content != "" && !strings.HasPrefix(text(invocation.Get("error")), "Runtime observations") {
			p.display.WriteString(content)
			p.updateLine(content)
		}
	}
}
func hasObservation(s string) bool {
	for _, m := range observation.FindAllStringSubmatchIndex(s, -1) {
		if m[2] == m[3] && boundary(s[m[1]:]) {
			return true
		}
	}
	return false
}

// bodyCloser scans only newly appended body text, including a partial closing
// tag and arbitrarily long whitespace split across chunks.
type bodyCloser struct {
	name                        string
	at, scanned, start, matched int
}

func (c *bodyCloser) find(s, name string, at int, final bool) []int {
	if c.name != name || c.at != at {
		*c = bodyCloser{name: name, at: at}
	}
	needle := "</" + name
	for c.scanned < len(s) {
		i := c.scanned
		ch, size := j.Rune(s[i:])
		c.scanned += size
		folded := ch
		if ch >= 'A' && ch <= 'Z' {
			folded += 'a' - 'A'
		}
		if c.matched < len(needle) && folded == rune(needle[c.matched]) {
			if c.matched == 0 {
				c.start = i
			}
			c.matched++
			continue
		}
		if c.matched == len(needle) {
			if ch == '>' {
				return []int{c.start, c.scanned}
			}
			if blank(ch) {
				continue
			}
		}
		c.matched = 0
		if ch == '<' {
			c.start = i
			c.matched = 1
		}
	}
	if final && c.matched == len(needle) {
		return []int{c.start, len(s)}
	}
	return nil
}
