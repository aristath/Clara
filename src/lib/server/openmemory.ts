import Database from "better-sqlite3"
import { join } from "node:path"
import { stat } from "node:fs/promises"
import { env } from "$env/dynamic/private"
import type { Settings } from "./settings"
import { expandPath, expandSettings, WORKSPACE_DIR } from "./workspace"

export interface OpenMemoryRecord {
	id: string
	content: string
	primary_sector: string
	tags: unknown
	metadata: unknown
	created_at: number | null
	updated_at: number | null
	last_seen_at: number | null
	salience: number | null
	decay_lambda: number | null
	version: number | null
	score?: number | null
}

export interface OpenMemoryStats {
	totalMemories: number
	recentMemories: number
	sectorCounts: Record<string, number>
	avgSalience: string
	decayStats: {
		total: number
		avgLambda: string
		minSalience: string
		maxSalience: string
	}
	system?: {
		memoryUsage?: number
		heapUsed?: number
		heapTotal?: number
		uptime?: { seconds: number; days: number; hours: number }
	}
	config?: Record<string, unknown>
	source: "api" | "sqlite"
}

const DEFAULT_OPENMEMORY_URL = "http://127.0.0.1:8082"

export function openMemoryBaseUrl(): string {
	return (env.OPENMEMORY_URL || DEFAULT_OPENMEMORY_URL).replace(/\/$/, "")
}

export function openMemoryDbPath(settings: Settings): string {
	const expanded = expandSettings(settings)
	const configured = expanded.mcpServers
		.find((server) => server.name.toLowerCase() === "openmemory")
		?.env?.OM_DB_PATH
	if (configured) return expandPath(configured, expanded.workspace || WORKSPACE_DIR)
	return join(expanded.workspace || WORKSPACE_DIR, "openmemory.sqlite")
}

function openDb(settings: Settings, readonly = true): Database.Database {
	return new Database(openMemoryDbPath(settings), { readonly, fileMustExist: true })
}

function parseJsonField(value: unknown): unknown {
	if (typeof value !== "string" || value.trim() === "") return value ?? null
	try { return JSON.parse(value) } catch { return value }
}

function toRecord(row: any): OpenMemoryRecord {
	return {
		id: String(row.id),
		content: String(row.content ?? ""),
		primary_sector: String(row.primary_sector ?? row.sector ?? ""),
		tags: parseJsonField(row.tags),
		metadata: parseJsonField(row.meta ?? row.metadata),
		created_at: row.created_at ?? null,
		updated_at: row.updated_at ?? null,
		last_seen_at: row.last_seen_at ?? row.lastSeen ?? null,
		salience: row.salience ?? null,
		decay_lambda: row.decay_lambda ?? null,
		version: row.version ?? null,
		score: row.score ?? null,
	}
}

async function fetchJson(path: string, init?: RequestInit): Promise<any> {
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), 8000)
	try {
		const res = await fetch(`${openMemoryBaseUrl()}${path}`, {
			...init,
			signal: controller.signal,
			headers: {
				"Content-Type": "application/json",
				...(init?.headers ?? {}),
			},
		})
		if (!res.ok) throw new Error(await res.text())
		return await res.json()
	} finally {
		clearTimeout(timeout)
	}
}

export async function getOpenMemoryStats(settings: Settings): Promise<OpenMemoryStats> {
	try {
		const data = await fetchJson("/dashboard/stats")
		return { ...data, source: "api" }
	} catch {
		return getSqliteStats(settings)
	}
}

async function getSqliteStats(settings: Settings): Promise<OpenMemoryStats> {
	const dbPath = openMemoryDbPath(settings)
	const db = openDb(settings)
	try {
		const total = db.prepare("select count(*) as count from memories").get() as { count: number }
		const recent = db.prepare("select count(*) as count from memories where created_at > ?").get(Date.now() - 86400000) as { count: number }
		const sectors = db.prepare("select primary_sector, count(*) as count from memories group by primary_sector").all() as Array<{ primary_sector: string; count: number }>
		const salience = db.prepare("select avg(salience) as avg, avg(decay_lambda) as avg_lambda, min(salience) as min_salience, max(salience) as max_salience from memories").get() as any
		let sizeMb = 0
		try { sizeMb = Math.round((await stat(dbPath)).size / 1024 / 1024) } catch {}
		return {
			totalMemories: total.count,
			recentMemories: recent.count,
			sectorCounts: Object.fromEntries(sectors.map((row) => [row.primary_sector, row.count])),
			avgSalience: Number(salience?.avg ?? 0).toFixed(3),
			decayStats: {
				total: total.count,
				avgLambda: Number(salience?.avg_lambda ?? 0).toFixed(3),
				minSalience: Number(salience?.min_salience ?? 0).toFixed(3),
				maxSalience: Number(salience?.max_salience ?? 0).toFixed(3),
			},
			system: { heapUsed: sizeMb, heapTotal: 1024, memoryUsage: Math.min(100, Math.round((sizeMb / 1024) * 100)) },
			source: "sqlite",
		}
	} finally {
		db.close()
	}
}

export async function listOpenMemoryRecords(
	settings: Settings,
	opts: { query?: string; sector?: string; limit?: number; offset?: number },
): Promise<{ items: OpenMemoryRecord[]; total: number; source: "api" | "sqlite" }> {
	const limit = clampInt(opts.limit, 1, 100, 25)
	const offset = Math.max(0, opts.offset ?? 0)
	const query = opts.query?.trim() ?? ""
	const sector = opts.sector?.trim() ?? ""

	if (query) {
		try {
			const body: Record<string, unknown> = { query, k: limit }
			if (sector) body.filters = { sector }
			const data = await fetchJson("/memory/query", { method: "POST", body: JSON.stringify(body) })
			const matches = Array.isArray(data.matches) ? data.matches : []
			return { items: matches.map(toRecord), total: matches.length, source: "api" }
		} catch {
			return listSqliteRecords(settings, { query, sector, limit, offset })
		}
	}

	try {
		const params = new URLSearchParams({ l: String(limit), u: String(offset) })
		if (sector) params.set("sector", sector)
		const data = await fetchJson(`/memory/all?${params}`)
		const items = Array.isArray(data.items) ? data.items.map(toRecord) : []
		const stats = await getOpenMemoryStats(settings)
		const total = sector ? stats.sectorCounts[sector] ?? items.length : stats.totalMemories
		return { items, total, source: "api" }
	} catch {
		/* fall back to local SQLite below */
	}

	return listSqliteRecords(settings, { sector, limit, offset })
}

function listSqliteRecords(
	settings: Settings,
	opts: { query?: string; sector?: string; limit: number; offset: number },
): { items: OpenMemoryRecord[]; total: number; source: "sqlite" } {
	const db = openDb(settings)
	try {
		const where: string[] = []
		const params: unknown[] = []
		if (opts.sector) {
			where.push("primary_sector = ?")
			params.push(opts.sector)
		}
		if (opts.query) {
			where.push("content like ?")
			params.push(`%${opts.query}%`)
		}
		const clause = where.length ? `where ${where.join(" and ")}` : ""
		const total = db.prepare(`select count(*) as count from memories ${clause}`).get(...params) as { count: number }
		const rows = db.prepare(`
			select id, content, primary_sector, tags, meta, created_at, updated_at, last_seen_at, salience, decay_lambda, version
			from memories
			${clause}
			order by coalesce(updated_at, created_at, 0) desc
			limit ? offset ?
		`).all(...params, opts.limit, opts.offset)
		return { items: rows.map(toRecord), total: total.count, source: "sqlite" }
	} finally {
		db.close()
	}
}

export async function getOpenMemoryRecord(settings: Settings, id: string): Promise<OpenMemoryRecord | null> {
	try {
		return toRecord(await fetchJson(`/memory/${encodeURIComponent(id)}`))
	} catch {
		/* fall back to local SQLite below */
	}

	const db = openDb(settings)
	try {
		const row = db.prepare(`
			select id, content, primary_sector, tags, meta, created_at, updated_at, last_seen_at, salience, decay_lambda, version
			from memories where id = ?
		`).get(id)
		return row ? toRecord(row) : null
	} finally {
		db.close()
	}
}

export async function reinforceOpenMemoryRecord(settings: Settings, id: string, boost = 0.05): Promise<void> {
	try {
		await fetchJson("/memory/reinforce", { method: "POST", body: JSON.stringify({ id, boost }) })
		return
	} catch {
		const db = openDb(settings, false)
		try {
			db.prepare(`
				update memories
				set salience = min(1.0, coalesce(salience, 0) + ?), last_seen_at = ?, updated_at = ?
				where id = ?
			`).run(boost, Date.now(), Date.now(), id)
		} finally {
			db.close()
		}
	}
}

export async function deleteOpenMemoryRecord(settings: Settings, id: string): Promise<void> {
	try {
		await fetchJson(`/memory/${encodeURIComponent(id)}`, { method: "DELETE" })
		return
	} catch {
		const db = openDb(settings, false)
		try {
			db.transaction(() => {
				db.prepare("delete from vectors where id = ?").run(id)
				db.prepare("delete from waypoints where src_id = ? or dst_id = ?").run(id, id)
				db.prepare("delete from memories where id = ?").run(id)
			})()
		} finally {
			db.close()
		}
	}
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.trunc(value)))
}
