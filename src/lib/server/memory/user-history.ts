const ACCOUNTS_MARKER = "\n\n## Original accounts — verbatim\n\n"

function renderMemory(metadata: { title?: string; memory: string }, tail: string): string {
	// An explicit byte boundary keeps arbitrary memory text separate from its attachments.
	return `\n${metadata.title ? `# ${metadata.title}\n\n` : ""}## Memory\n\n<!-- clara-memory-summary-bytes:${Buffer.byteLength(metadata.memory, "utf8")} -->\n${metadata.memory}${tail}`
}

/** Body arguments are always literal standalone text, never a storage document. */
export function replaceMemoryText(body: string, title: string | undefined, text: string): string {
	const previous = standaloneMemory(body)
	if (previous) return renderMemory({ title, memory: text }, body.slice(previous.endOffset))
	// A literal account can itself describe a complete memory document.
	return text
}

/** Extract the canonical standalone section, never a similarly named heading in testimony. */
export function standaloneMemory(
	body: string,
): { text: string; startLine: number; endLine: number; endOffset: number } | undefined {
	const header = /^\n?(?:# [^\n]+\n\n)?## Memory\n\n<!-- clara-memory-summary-bytes:(\d+) -->\n/.exec(body)
	if (header) {
		const length = Number(header[1])
		const bytes = Buffer.from(body.slice(header[0].length), "utf8")
		if (!Number.isSafeInteger(length) || length > bytes.length) return undefined
		const text = bytes.subarray(0, length).toString("utf8")
		const endOffset = header[0].length + text.length
		if (Buffer.byteLength(text, "utf8") !== length || !body.slice(endOffset).startsWith(ACCOUNTS_MARKER))
			return undefined
		const startLine = body.slice(0, header[0].length).split("\n").length
		return { text, startLine, endLine: startLine + text.split("\n").length - 1, endOffset }
	}
	// Read existing documents without rewriting them merely because they were opened.
	const match = /^\n?# [^\n]+\n\n## Memory\n\n([\s\S]+?)\n\n## Original accounts — verbatim\n\n/.exec(body)
	if (!match) return undefined
	const start = match[0].indexOf(match[1], match[0].indexOf("## Memory\n\n") + "## Memory\n\n".length)
	const startLine = body.slice(0, start).split("\n").length
	return {
		text: match[1],
		startLine,
		endLine: startLine + match[1].split("\n").length - 1,
		endOffset: start + match[1].length,
	}
}
