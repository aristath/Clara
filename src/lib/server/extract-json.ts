/**
 * Extract the first balanced JSON array or object substring from a string.
 *
 * Local LLMs reliably ignore "Return ONLY a JSON array" and emit prose +
 * JSON. Feeding the whole thing to `jsonrepair` makes it worse — its
 * heuristic for "make this string valid JSON" wraps the prose AND the
 * actual array into a synthetic outer array (`["prose", [...real]]`),
 * producing valid JSON that's semantically catastrophic for downstream
 * loops.
 *
 * This extractor walks the input until it finds an opening `[` or `{`,
 * then scans forward tracking string state and escapes so brackets inside
 * strings don't interfere, returning the balanced span. Inner brackets of
 * the OPPOSITE type are treated as content (a `{...}` inside an outer
 * `[...]` doesn't change the array's bracket depth).
 *
 * If no `[`/`{` is found, returns the input trimmed (let downstream
 * parsing fail with a clear error). If the first opener never balances
 * before EOF, returns from the opener onward — `jsonrepair` may still
 * salvage it.
 */
export function extractJsonBlock(s: string): string {
	const trimmed = s.trim()

	// Find the first JSON-like opening character that isn't inside a string.
	// At top level we don't have a containing string, so this is a simple scan.
	let start = -1
	for (let i = 0; i < trimmed.length; i++) {
		const c = trimmed[i]
		if (c === "[" || c === "{") {
			start = i
			break
		}
	}
	if (start === -1) return trimmed

	const opener = trimmed[start]
	const closer = opener === "[" ? "]" : "}"
	let depth = 0
	let inString = false
	let escape = false

	for (let i = start; i < trimmed.length; i++) {
		const c = trimmed[i]

		if (inString) {
			if (escape) { escape = false; continue }
			if (c === "\\") { escape = true; continue }
			if (c === '"')  { inString = false; continue }
			continue
		}

		if (c === '"') { inString = true; continue }
		if (c === opener) depth++
		else if (c === closer) {
			depth--
			if (depth === 0) return trimmed.slice(start, i + 1)
		}
	}

	// Unbalanced — return from the first opener onward and let jsonrepair try.
	return trimmed.slice(start)
}
