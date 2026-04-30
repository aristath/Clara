import Database from "better-sqlite3"
import { readFile, writeFile, unlink } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import type { DatabaseDefinition, TableDefinition } from "$lib/types/database"
import { OVERLAY_DIR, getCachedMergeFileLists, invalidateFileCache } from "./overlay"

const CORE_DATA_DIR = join(process.cwd(), "data", "databases")
const OVERLAY_DATA_DIR = join(OVERLAY_DIR, "databases")
const DBS_DIR = join(homedir(), ".assistant", "dbs")

async function ensureDirs() {
	mkdirSync(OVERLAY_DIR, { recursive: true })
	mkdirSync(OVERLAY_DATA_DIR, { recursive: true })
}

export function getDBPath(id: string): string {
	return join(DBS_DIR, `${id}.db`)
}

function buildCreateSQL(table: TableDefinition): string {
	const cols = table.columns.map((c) => {
		let def = `"${c.name}" ${c.type}`
		if (c.notNull)              def += " NOT NULL"
		if (c.default !== undefined) {
				const val = typeof c.default === "string" ? `'${c.default}'` : c.default
				def += ` DEFAULT ${val}`
			}
		return def
	})
	if (table.primaryKey && table.primaryKey.length > 0) {
		cols.push(`PRIMARY KEY (${table.primaryKey.map((k) => `"${k}"`).join(", ")})`)
	}
	return `CREATE TABLE IF NOT EXISTS "${table.name}" (${cols.join(", ")})`
}

export function initDatabase(def: DatabaseDefinition): void {
	const db = new Database(getDBPath(def.id))
	try {
		for (const table of def.tables) {
			db.exec(buildCreateSQL(table))
		}
	} finally {
		db.close()
	}
}

export function queryDatabase(id: string, sql: string, params: unknown[] = []): string {
	const isSelect = /^\s*SELECT\b/i.test(sql)
	const db = new Database(getDBPath(id), isSelect ? { readonly: true } : {})
	try {
		const stmt = db.prepare(sql)
		if (isSelect) {
			const rows = stmt.all(...(params as any[]))
			return JSON.stringify(rows, null, 2)
		} else {
			const info = stmt.run(...(params as any[]))
			return JSON.stringify({ changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) })
		}
	} finally {
		db.close()
	}
}

export async function listDatabases(): Promise<DatabaseDefinition[]> {
	const files = await getCachedMergeFileLists(CORE_DATA_DIR, OVERLAY_DATA_DIR, ".json")
	const settled = await Promise.allSettled(
		files.map(async (f) => {
			const raw = await readFile(f.fullPath, "utf-8")
			return JSON.parse(raw) as DatabaseDefinition
		})
	)
	const results: DatabaseDefinition[] = []
	for (const r of settled) {
		if (r.status === "fulfilled") results.push(r.value)
		else console.error("Failed to load database definition:", r.reason)
	}
	return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export async function getDatabase(id: string): Promise<DatabaseDefinition | null> {
	const overlayPath = join(OVERLAY_DATA_DIR, `${id}.json`)
	try {
		const raw = await readFile(overlayPath, "utf-8")
		return JSON.parse(raw) as DatabaseDefinition
	} catch { /* not in overlay */ }

	const corePath = join(CORE_DATA_DIR, `${id}.json`)
	try {
		const raw = await readFile(corePath, "utf-8")
		return JSON.parse(raw) as DatabaseDefinition
	} catch {
		return null
	}
}

export async function saveDatabase(def: DatabaseDefinition): Promise<DatabaseDefinition> {
	await ensureDirs()
	const updated = { ...def, updatedAt: new Date().toISOString() }
	await writeFile(join(OVERLAY_DATA_DIR, `${updated.id}.json`), JSON.stringify(updated, null, 2))
	initDatabase(updated)
	invalidateFileCache()
	return updated
}

export async function createDatabase(partial: { name?: string; description?: string }): Promise<DatabaseDefinition> {
	const now = new Date().toISOString()
	const def: DatabaseDefinition = {
		id: randomUUID(),
		name: partial.name ?? "New Database",
		description: partial.description,
		tables: [],
		createdAt: now,
		updatedAt: now,
	}
	return saveDatabase(def)
}

export async function deleteDatabase(id: string): Promise<void> {
	const overlayPath = join(OVERLAY_DATA_DIR, `${id}.json`)
	try {
		await unlink(overlayPath)
	} catch (err: any) {
		if (err.code !== "ENOENT") throw err
	}
	// Also remove the SQLite data file
	try {
		await unlink(getDBPath(id))
	} catch (err: any) {
		if (err.code !== "ENOENT") throw err
	}
	invalidateFileCache()
}

export function buildSchemaContext(defs: DatabaseDefinition[]): string {
	if (defs.length === 0) return ""
	const lines: string[] = ["You have access to the following databases via the db_query tool:"]
	for (const def of defs) {
		lines.push(`\nDatabase "${def.id}"${def.description ? ` — ${def.description}` : ""}`)
		for (const table of def.tables) {
			const cols = table.columns.map((c) => {
				let s = `${c.name} ${c.type}`
				if (c.notNull) s += " NOT NULL"
				return s
			}).join(", ")
			const pk = table.primaryKey?.length ? ` [PK: ${table.primaryKey.join(", ")}]` : ""
			lines.push(`  ${table.name}(${cols})${pk}`)
		}
	}
	lines.push("\nTips: use INSERT OR REPLACE for upserts; store dates as ISO text (YYYY-MM-DD).")
	return lines.join("\n")
}
