export type FrontmatterValue = string | number | boolean | string[]
export type FrontmatterMeta = Record<string, FrontmatterValue>

export function parseFrontmatter(raw: string): { meta: FrontmatterMeta; body: string } {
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

	const meta: FrontmatterMeta = {}
	let listKey: string | null = null

	for (const line of fmLines) {
		// Accept any leading whitespace before "- " as a list item
		const listMatch = /^[ \t]+-\s+(.+)$/.exec(line)
		if (listMatch && listKey !== null) {
			const list = meta[listKey]
			if (Array.isArray(list)) {
				list.push(listMatch[1].trim())
				continue
			}
		}
		listKey = null
		const colon = line.indexOf(":")
		if (colon === -1) continue
		const key = line.slice(0, colon).trim()
		const val = line.slice(colon + 1).trim()
		if (val === "") {
			meta[key] = []
			listKey = key
		} else if (
			(val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
			(val.startsWith("'") && val.endsWith("'") && val.length >= 2)
		) {
			// Quoted strings preserve their literal content
			meta[key] = val.slice(1, -1)
		} else if (val === "true" || val === "false") {
			meta[key] = val === "true"
		} else if (/^-?\d+(\.\d+)?$/.test(val)) {
			// Only coerce strict numeric literals, not anything Number() happens to accept
			meta[key] = Number(val)
		} else {
			meta[key] = val
		}
	}

	return { meta, body }
}
