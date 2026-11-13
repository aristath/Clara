// Textarea representation only. Go normalizes and evaluates these phrases.
export function phrasesToText(phrases) {
	return phrases.join("\n")
}
export function phrasesFromText(text) {
	return text.split(/\r?\n/)
}
