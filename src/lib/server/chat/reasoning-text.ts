export interface ReasoningSegment {
	type: "MESSAGE" | "REASONING"
	body: string
	unclosed?: boolean
}

/** Legacy provider tags delimit reasoning; Markdown code examples remain literal text. */
export function reasoningSegments(text: string, caseInsensitive = false): ReasoningSegment[] {
	const segments: ReasoningSegment[] = []
	const tokens = /`+|~{3,}|<\/?think>/gi
	let offset = 0,
		inline = 0,
		fence: { character: string; length: number } | null = null
	for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
		const token = match[0],
			start = match.index
		let escapes = 0
		for (let index = start - 1; index >= 0 && text[index] === "\\"; index--) escapes++
		if (escapes % 2) continue
		const code = token.startsWith("`") || token.startsWith("~")
		const lineStart = text.lastIndexOf("\n", start - 1) + 1
		const atLineStart = /^ {0,3}$/.test(text.slice(lineStart, start))
		if (fence) {
			if (code && atLineStart && token.startsWith(fence.character) && token.length >= fence.length) fence = null
			continue
		}
		if (code) {
			if (inline) {
				if (token.startsWith("`") && token.length === inline) inline = 0
			} else if (token.length >= 3 && atLineStart) fence = { character: token[0], length: token.length }
			else if (token.startsWith("`")) inline = token.length
			continue
		}
		if (inline || (caseInsensitive ? token.toLowerCase() !== "<think>" : token !== "<think>")) continue
		const close = new RegExp("</think>", caseInsensitive ? "gi" : "g")
		close.lastIndex = start + token.length
		const closing = close.exec(text)
		if (start > offset) segments.push({ type: "MESSAGE", body: text.slice(offset, start) })
		segments.push({
			type: "REASONING",
			body: text.slice(start + token.length, closing?.index ?? text.length),
			...(!closing ? { unclosed: true } : {}),
		})
		offset = closing ? closing.index + closing[0].length : text.length
		tokens.lastIndex = offset
	}
	if (offset < text.length || !segments.length) segments.push({ type: "MESSAGE", body: text.slice(offset) })
	return segments
}
