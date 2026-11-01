package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
	"regexp"
	"strings"
)

// JavaScript keeps unpaired UTF16 surrogates unchanged while lowercasing.
func lower(s string) string {
	var out strings.Builder
	start := 0
	for at := 0; at < len(s); {
		ch, size := j.Rune(s[at:])
		if ch >= 0xd800 && ch <= 0xdfff {
			out.WriteString(cases.Lower(language.Und).String(s[start:at]))
			out.WriteString(s[at : at+size])
			start = at + size
		}
		at += size
	}
	if start == 0 {
		return cases.Lower(language.Und).String(s)
	}
	out.WriteString(cases.Lower(language.Und).String(s[start:]))
	return out.String()
}
func asciiLower(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			b := []byte(s)
			for k := i; k < len(b); k++ {
				if b[k] >= 'A' && b[k] <= 'Z' {
					b[k] += 'a' - 'A'
				}
			}
			return string(b)
		}
	}
	return s
}

// The predecessor's /i expressions use ASCII syntax without JavaScript's /u
// flag. RE2 Unicode case folding would otherwise recognize literal ſ and K as
// shortcode syntax. Folding ASCII preserves both spelling and byte positions.
type foldedPattern struct{ expression *regexp.Regexp }

func foldPattern(pattern string) foldedPattern {
	return foldedPattern{regexp.MustCompile(strings.TrimPrefix(pattern, "(?i)"))}
}
func (p foldedPattern) MatchString(s string) bool { return p.expression.MatchString(asciiLower(s)) }
func (p foldedPattern) FindStringIndex(s string) []int {
	return p.expression.FindStringIndex(asciiLower(s))
}
func (p foldedPattern) FindStringSubmatchIndex(s string) []int {
	return p.expression.FindStringSubmatchIndex(asciiLower(s))
}
func (p foldedPattern) FindAllStringSubmatchIndex(s string, n int) [][]int {
	return p.expression.FindAllStringSubmatchIndex(asciiLower(s), n)
}
func (p foldedPattern) ReplaceAllStringFunc(s string, replace func(string) string) string {
	var out strings.Builder
	previous := 0
	for _, m := range p.expression.FindAllStringIndex(asciiLower(s), -1) {
		out.WriteString(s[previous:m[0]])
		out.WriteString(replace(s[m[0]:m[1]]))
		previous = m[1]
	}
	out.WriteString(s[previous:])
	return out.String()
}
