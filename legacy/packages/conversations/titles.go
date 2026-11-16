package conversations

import (
	"regexp"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

const emptyChatTitle = "New chat"
const titleWhitespace = `[\t\n\v\f\r \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`

var titleSpaces = regexp.MustCompile(titleWhitespace + `+`)
var titleHeading = regexp.MustCompile(`^` + titleWhitespace + `{0,3}#{1,6}` + titleWhitespace + `+`)
var titleAttachments = regexp.MustCompile(`(?i)\[(?:Image|File|External context)[^\]]*\]`)
var titleSentence = regexp.MustCompile(`[.!?] `)
var titleThinking = regexp.MustCompile(`(?is)<think>.*?</think>`)
var titleLabel = regexp.MustCompile(`(?i)^` + titleWhitespace + `*(?:title|chat title)` + titleWhitespace + `*:` + titleWhitespace + `*`)
var titleGreetingNoise = regexp.MustCompile(`[^\p{L}\p{N}` + titleWhitespace[1:len(titleWhitespace)-1] + `]`)
var titleGreeting = regexp.MustCompile(`^(?:(?:hi|hey|hello|helo+)(?: clara)?|yo|clara|good (?:morning|afternoon|evening)|how are you|are you there|you there|we need to talk|can we talk|quick question|help)$`)

func cleanTitle(value string) string {
	title := titleHeading.ReplaceAllString(j.Trim(value), "")
	title = strings.Trim(title, "`'“”‘’\"")
	title = j.Trim(strings.TrimRight(titleSpaces.ReplaceAllString(title, " "), ".!?,;:"))
	if len(j.CodeUnits(title)) <= 72 {
		return title
	}
	shortened := sliceUTF16(title, 0, 73)
	boundary := strings.LastIndex(shortened, " ")
	if boundary >= 0 && len(j.CodeUnits(shortened[:boundary])) >= 32 {
		title = j.Trim(shortened[:boundary])
	} else {
		title = j.Trim(sliceUTF16(shortened, 0, 72))
	}
	return strings.TrimRight(title, ".!?,;:")
}
func fallbackChatTitle(text string) string {
	normalized := titleAttachments.ReplaceAllString(text, " ")
	normalized = titleHeading.ReplaceAllString(normalized, "")
	normalized = j.Trim(titleSpaces.ReplaceAllString(normalized, " "))
	if normalized == "" {
		return "Shared content"
	}
	if sentence := titleSentence.FindStringIndex(normalized); sentence != nil {
		normalized = normalized[:sentence[0]+1]
	}
	if title := cleanTitle(normalized); title != "" {
		return title
	}
	return "Conversation"
}
func generatedChatTitle(value string) any {
	withoutThinking := j.Trim(titleThinking.ReplaceAllString(value, " "))
	for _, line := range strings.Split(withoutThinking, "\n") {
		if j.Trim(line) == "" {
			continue
		}
		line = titleHeading.ReplaceAllString(line, "")
		title := cleanTitle(titleLabel.ReplaceAllString(line, ""))
		if title != "" && title != emptyChatTitle {
			return title
		}
		break
	}
	return nil
}
func waitForChatTitle(text string) bool {
	text = titleGreetingNoise.ReplaceAllString(lower(text), " ")
	return titleGreeting.MatchString(j.Trim(titleSpaces.ReplaceAllString(text, " ")))
}
