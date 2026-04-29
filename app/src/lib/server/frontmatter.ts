export function parseFrontmatter(raw: string): { meta: Record<string, any>; body: string } {
	// Normalize line endings so CRLF files parse identically to LF files
	const text = raw.replace(/\r\n/g, "\n")

	if (!text.startsWith("---\n")) return { meta: {}, body: text }

	// Support closing --- with or without a trailing newline (EOF)
	let end = text.indexOf("\n---\n", 4)
	let bodyStart: number
	if (end !== -1) {
		bodyStart = end + 5
	} else if (text.endsWith("\n---")) {
		end = text.length - 4
		bodyStart = text.length
	} else {
		return { meta: {}, body: text }
	}

	const fmLines = text.slice(4, end).split("\n")
	const body = text.slice(bodyStart)

	const meta: Record<string, any> = {}
	let listKey: string | null = null

	for (const line of fmLines) {
		// Accept any leading whitespace before "- " as a list item
		const listMatch = /^[ \t]+-\s+(.+)$/.exec(line)
		if (listMatch && listKey !== null) {
			meta[listKey].push(listMatch[1].trim())
			continue
		}
		listKey = null
		const colon = line.indexOf(":")
		if (colon === -1) continue
		const key = line.slice(0, colon).trim()
		const val = line.slice(colon + 1).trim()
		if (val === "") {
			meta[key] = []
			listKey = key
		} else {
			const num = Number(val)
			meta[key] = Number.isNaN(num) ? val : num
		}
	}

	return { meta, body }
}
