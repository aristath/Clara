import Database from "better-sqlite3"
import type { ToolCatalogItem } from "$lib/types/tools"

const STOP_WORDS = new Set(
	"a an and are as at be by can do for from how i in is it my of on or please that the this to use with".split(" "),
)

/** BM25 retrieval over the permitted live catalogue; no model call or persistent index. */
export function searchToolCatalog(tools: ToolCatalogItem[], query: string, limit = 5): ToolCatalogItem[] {
	if (!query.trim() || query.length > 2048) throw new Error("Tool search query must contain 1 to 2048 characters")
	if (!Number.isInteger(limit) || limit < 1 || limit > 10)
		throw new Error("Tool search limit must be an integer from 1 to 10")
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
			.all(words.map((word) => `"${word}"`).join(" OR "), limit) as { rowid: number }[]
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
