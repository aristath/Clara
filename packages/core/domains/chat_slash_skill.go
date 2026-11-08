package domains

import (
	"strings"

	conversations "github.com/aristath/go-conversations"
	instructions "github.com/aristath/go-instructions"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

func chatSlashSkill(messages []any) string {
	for i := len(messages) - 1; i >= 0; i-- {
		message := objectValue(messages[i])
		if message.Get("role") != "user" {
			continue
		}
		text := j.Trim(contextText(message.Copy().Merge(j.New("content", conversations.NormalizeContent(message.Get("content"))))))
		if !strings.HasPrefix(text, "/") {
			return ""
		}
		tokens := chatSlashTokens(text[1:])
		if len(tokens) < 2 {
			return ""
		}
		name := cases.Lower(language.Und).String(tokens[0])
		switch name {
		case "new", "sessions", "model", "clear", "help":
			return ""
		}
		normalized, err := instructions.SanitizeID(name)
		if err != nil || normalized != name {
			return ""
		}
		return normalized
	}
	return ""
}

// The existing command grammar: single/double quotes, with escaping only in
// double quotes. An empty quoted argument still counts as a supplied argument.
func chatSlashTokens(text string) []string {
	space := func(at int) bool { r, n := j.Rune(text[at:]); return n > 0 && j.Trim(string(r)) == "" }
	result := []string{}
	for i := 0; i < len(text); {
		for i < len(text) && space(i) {
			_, n := j.Rune(text[i:])
			i += n
		}
		if i == len(text) {
			break
		}
		var token strings.Builder
		for i < len(text) && !space(i) {
			quote := text[i]
			if quote != '\'' && quote != '"' {
				_, n := j.Rune(text[i:])
				token.WriteString(text[i : i+n])
				i += n
				continue
			}
			i++
			for i < len(text) && text[i] != quote {
				if quote == '"' && text[i] == '\\' && i+1 < len(text) {
					i++
				}
				_, n := j.Rune(text[i:])
				token.WriteString(text[i : i+n])
				i += n
			}
			if i < len(text) {
				i++
			}
		}
		result = append(result, token.String())
	}
	return result
}
