import Database from "better-sqlite3"
import type { ToolCatalogItem } from "$lib/types/tools"

const STOP_WORDS = new Set(
	"a an and are as at be by can do for from how i in is it my of on or please that the this to use with".split(" "),
)

/** Explicit identifiers must never fall back to unrelated matches on their component words. */
export function explicitToolNames(query: string): string[] {
	return [
		...new Set(
			(query.match(/\b[a-zA-Z][a-zA-Z0-9-]*(?:_[a-zA-Z0-9_-]+)+\b/gu) ?? []).map((name) => name.toLowerCase()),
		),
	]
}

/** BM25 retrieval over the permitted live catalogue; no model call or persistent index. */
export function searchToolCatalog(tools: ToolCatalogItem[], query: string, limit = 5): ToolCatalogItem[] {
	if (!query.trim() || query.length > 2048) throw new Error("Tool search query must contain 1 to 2048 characters")
	if (!Number.isInteger(limit) || limit < 1 || limit > 10)
		throw new Error("Tool search limit must be an integer from 1 to 10")
	const identifiers = explicitToolNames(query)
	const exact = tools.filter((tool) => tool.name.toLowerCase() === query.trim().toLowerCase())
	if (exact.length) return exact.slice(0, limit)
	const named = tools.filter((tool) => identifiers.includes(tool.name.toLowerCase()))
	if (named.length) return named.slice(0, limit)
	const service = tools.filter((tool) => tool.serverName?.toLowerCase() === query.trim().toLowerCase())
	if (service.length) return service.slice(0, limit)
	if (identifiers.includes(query.trim().toLowerCase())) return []
	const words = [...new Set(splitWords(query).filter((word) => !STOP_WORDS.has(word)))]
	if (!words.length || !tools.length) return []
	const db = new Database(":memory:")
	try {
		db.exec(
			"CREATE VIRTUAL TABLE tool_search USING fts5(name, description, category, server, tokenize='porter unicode61 remove_diacritics 2')",
		)
		const insert = db.prepare("INSERT INTO tool_search VALUES (?, ?, ?, ?)")
		db.transaction(() => {
			for (const tool of tools)
				insert.run(
					splitWords(tool.name).join(" "),
					splitWords(tool.description).join(" "),
					splitWords(tool.category).join(" "),
					splitWords(tool.serverName ?? "").join(" "),
				)
		})()
		const rows = db
			.prepare(
				"SELECT rowid FROM tool_search WHERE tool_search MATCH ? ORDER BY bm25(tool_search, 5.0, 1.0, 1.5, 2.0), rowid LIMIT ?",
			)
			.all(words.map((word) => `"${word}"`).join(" AND "), limit) as { rowid: number }[]
		return rows.map((row) => tools[row.rowid - 1])
	} finally {
		db.close()
	}
}

function splitWords(text: string): string[] {
	return (
		text
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.normalize("NFKD")
			.replace(/\p{M}/gu, "")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	)
}
