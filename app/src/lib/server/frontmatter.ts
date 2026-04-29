export function parseFrontmatter(raw: string): { meta: Record<string, any>; body: string } {
	if (!raw.startsWith("---\n")) return { meta: {}, body: raw }
	const end = raw.indexOf("\n---\n", 4)
	if (end === -1) return { meta: {}, body: raw }
	const fmLines = raw.slice(4, end).split("\n")
	const body = raw.slice(end + 5)

	const meta: Record<string, any> = {}
	let listKey: string | null = null

	for (const line of fmLines) {
		if (line.startsWith("  - ") && listKey !== null) {
			meta[listKey].push(line.slice(4).trim())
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
