export interface SecuritiesMemoryRewrite {
	content: string
	tags: string[]
	metadata: Record<string, unknown>
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const SOURCE_SUFFIX = /\s*\(?\s*source:\s*(https?:\/\/[^\s)]+)\s*\)?\s*$/i
const AFFECTED_SUFFIX = /\s*\|\s*affected:\s*(\[[\s\S]*?\]|[^|()]+)\s*$/i

export function parseLegacySecuritiesMemory(content: string): SecuritiesMemoryRewrite | null {
	const parts = content.split("|").map((part) => part.trim())
	if (parts.length < 4 || !DATE_ONLY.test(parts[0] ?? "")) return null

	const asOf = parts[0]
	const scope = parts[1]
	const kindOrTheme = parts[2]
	let body = parts.slice(3).join(" | ").trim()
	if (!scope || !kindOrTheme || !body) return null

	const metadata: Record<string, unknown> = {
		domain: "securities",
		primary_sector: "securities",
		as_of: asOf,
	}
	const tags = ["securities"]

	const sourceMatch = body.match(SOURCE_SUFFIX)
	if (sourceMatch?.[1]) {
		metadata.sourceUrl = sourceMatch[1]
		body = body.replace(SOURCE_SUFFIX, "").trim()
	}

	const affectedMatch = body.match(AFFECTED_SUFFIX)
	if (affectedMatch?.[1]) {
		const affectedSymbols = parseAffectedSymbols(affectedMatch[1])
		if (affectedSymbols.length > 0) metadata.affected_symbols = affectedSymbols
		body = body.replace(AFFECTED_SUFFIX, "").trim()
	}

	if (scope.toLowerCase() === "macro") {
		metadata.kind = "macro"
		metadata.theme = kindOrTheme
		tags.push("macro", kindOrTheme)
	} else {
		metadata.symbol = scope
		metadata.kind = kindOrTheme
		tags.push(scope, kindOrTheme)
	}

	if (!body) return null
	return {
		content: body,
		tags: uniqueStrings(tags),
		metadata,
	}
}

function parseAffectedSymbols(value: string): string[] {
	const trimmed = value.trim()
	if (!trimmed) return []
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed)
			if (Array.isArray(parsed)) return uniqueStrings(parsed.flatMap((item) => typeof item === "string" ? item : []))
		} catch {
			return []
		}
	}
	return uniqueStrings(trimmed.split(",").map((part) => part.trim()))
}

function uniqueStrings(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}
