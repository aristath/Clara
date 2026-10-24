/** Only context-free continuation phrases, never short factual statements. */
export function isContinuation(text: string): boolean {
	return /^(?:(?:ok(?:ay)?|yes|sure)[,.!\s]*)?(?:please\s+)?(?:continue|proceed|go on|keep going|carry on)(?:\s+please)?[.!\s]*$/i.test(
		text.trim(),
	)
}
