import Database from "better-sqlite3"
import { join } from "node:path"
import { stat } from "node:fs/promises"
import { env } from "$env/dynamic/private"
import type { Settings } from "./settings"
import { expandPath, expandSettings, WORKSPACE_DIR } from "./workspace"
import type {
	MemoryListOptions,
	MemoryListResult,
	MemoryProjection,
	MemoryRecord,
	MemorySearchOptions,
	MemorySearchMatch,
	MemoryStats,
	MemoryStore,
	MemoryStoreDiagnostics,
	MemoryStoreInput,
	MemoryStoreResult,
} from "./memory-store"

const DEFAULT_OPENMEMORY_URL = "http://127.0.0.1:8082"
const PROJECTION_ITERATIONS = 36
const PROJECTION_NEIGHBORS = 5

let projectionCache: MemoryProjection | null = null

export class OpenMemoryStore implements MemoryStore {
	readonly backend = "openmemory"

	constructor(private readonly settings: Settings) {}

	stats(): Promise<MemoryStats> {
		return getMemoryStats(this.settings)
	}

	list(options: MemoryListOptions): Promise<MemoryListResult> {
		return listMemoryRecords(this.settings, options)
	}

	search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		return queryMemoryRecords(this.settings, query, options)
	}

	searchSimilar(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		return queryMemoryRecords(this.settings, query, options)
	}

	store(input: MemoryStoreInput): Promise<MemoryStoreResult> {
		return storeMemoryRecord(this.settings, input)
	}

	get(id: string): Promise<MemoryRecord | null> {
		return getMemoryRecord(this.settings, id)
	}

	reinforce(id: string, boost = 0.05): Promise<void> {
		return reinforceMemoryRecord(this.settings, id, boost)
	}

	delete(id: string): Promise<void> {
		return deleteMemoryRecord(this.settings, id)
	}

	projection(): MemoryProjection {
		return getMemoryProjection(this.settings)
	}

	diagnostics(): MemoryStoreDiagnostics {
		return {
			backend: this.backend,
			baseUrl: openMemoryBaseUrl(this.settings),
			dbPath: openMemoryDbPath(this.settings),
		}
	}
}

function openMemoryBaseUrl(settings?: Settings): string {
	if (settings) {
		const expanded = expandSettings(settings)
		const configured = expanded.mcpServers
			.find((server) => server.name.toLowerCase() === "openmemory")
			?.env
		const fromSettings = configured?.OPENMEMORY_URL || configured?.OM_BASE_URL || configured?.OM_URL
		if (fromSettings) return fromSettings.replace(/\/$/, "")
		if (!env.OPENMEMORY_URL) return ""
	}
	return (env.OPENMEMORY_URL || DEFAULT_OPENMEMORY_URL).replace(/\/$/, "")
}

function openMemoryDbPath(settings: Settings): string {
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

function toRecord(row: any): MemoryRecord {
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
	}
}

function toSearchMatch(row: any): MemorySearchMatch {
	const record = toRecord(row)
	const relevance = typeof row.score === "number" ? row.score : null
	return {
		...record,
		relevance,
		similarity: null,
	}
}

async function fetchJson(settings: Settings, path: string, init?: RequestInit, timeoutMs = 8000): Promise<any> {
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const baseUrl = openMemoryBaseUrl(settings)
		if (!baseUrl) throw new Error("OpenMemory HTTP API is not configured for this profile")
		const res = await fetch(`${baseUrl}${path}`, {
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

async function getMemoryStats(settings: Settings): Promise<MemoryStats> {
	try {
		const data = await fetchJson(settings, "/dashboard/stats")
		return { ...data, source: "api" }
	} catch {
		return getSqliteStats(settings)
	}
}

async function getSqliteStats(settings: Settings): Promise<MemoryStats> {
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

async function listMemoryRecords(
	settings: Settings,
	opts: MemoryListOptions,
): Promise<MemoryListResult> {
	const limit = clampInt(opts.limit, 1, 100, 25)
	const offset = Math.max(0, opts.offset ?? 0)
	const query = opts.query?.trim() ?? ""
	const sector = opts.sector?.trim() ?? ""

	if (query) {
		try {
			const body: Record<string, unknown> = { query, k: limit }
			if (sector) body.filters = { sector }
			const data = await fetchJson(settings, "/memory/query", { method: "POST", body: JSON.stringify(body) })
			const matches = Array.isArray(data.matches) ? data.matches : []
			return { items: matches.map(toRecord), total: matches.length, source: "api" }
		} catch {
			return listSqliteRecords(settings, { query, sector, limit, offset })
		}
	}

	try {
		const params = new URLSearchParams({ l: String(limit), u: String(offset) })
		if (sector) params.set("sector", sector)
		const data = await fetchJson(settings, `/memory/all?${params}`)
		const items = Array.isArray(data.items) ? data.items.map(toRecord) : []
		const stats = await getMemoryStats(settings)
		const total = sector ? stats.sectorCounts?.[sector] ?? items.length : stats.totalMemories
		return { items, total, source: "api" }
	} catch {
		/* fall back to local SQLite below */
	}

	return listSqliteRecords(settings, { sector, limit, offset })
}

async function queryMemoryRecords(
	settings: Settings,
	query: string,
	opts: MemorySearchOptions = {},
): Promise<MemorySearchMatch[]> {
	const text = query.trim()
	if (!text) return []
	const limit = clampInt(opts.limit, 1, 20, 5)
	const body: Record<string, unknown> = { query: text, k: limit }
	if (opts.sector?.trim()) body.filters = { sector: opts.sector.trim() }
	const data = await fetchJson(settings, "/memory/query", { method: "POST", body: JSON.stringify(body) }, opts.timeoutMs ?? 1800)
	const matches = Array.isArray(data.matches) ? data.matches : []
	return matches.map(toSearchMatch)
}

async function storeMemoryRecord(
	settings: Settings,
	input: MemoryStoreInput,
): Promise<MemoryStoreResult> {
	const content = input.content.trim()
	if (!content) throw new Error("OpenMemory content is required")
	const body: Record<string, unknown> = { content }
	if (input.tags?.length) body.tags = input.tags
	if (input.metadata && Object.keys(input.metadata).length > 0) body.metadata = input.metadata
	if (input.userId?.trim()) body.user_id = input.userId.trim()
	const data = await fetchJson(settings, "/memory/add", {
		method: "POST",
		body: JSON.stringify(body),
	}, 15_000)
	if (!data?.id) throw new Error("OpenMemory store response did not include an id")
	return {
		id: String(data.id),
		content: typeof data.content === "string" ? data.content : content,
		primary_sector: typeof data.primary_sector === "string" ? data.primary_sector : undefined,
		sectors: Array.isArray(data.sectors) ? data.sectors.map(String) : undefined,
		user_id: typeof data.user_id === "string" ? data.user_id : null,
	}
}

function listSqliteRecords(
	settings: Settings,
	opts: { query?: string; sector?: string; limit: number; offset: number },
): { items: MemoryRecord[]; total: number; source: "sqlite" } {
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

async function getMemoryRecord(settings: Settings, id: string): Promise<MemoryRecord | null> {
	try {
		return toRecord(await fetchJson(settings, `/memory/${encodeURIComponent(id)}`))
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

async function reinforceMemoryRecord(settings: Settings, id: string, boost = 0.05): Promise<void> {
	try {
		await fetchJson(settings, "/memory/reinforce", { method: "POST", body: JSON.stringify({ id, boost }) })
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

async function deleteMemoryRecord(settings: Settings, id: string): Promise<void> {
	try {
		await fetchJson(settings, `/memory/${encodeURIComponent(id)}`, { method: "DELETE" })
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

function getMemoryProjection(settings: Settings): MemoryProjection {
	const db = openDb(settings)
	try {
		const stamp = db.prepare(`
			select
				count(*) as count,
				coalesce(max(created_at), 0) as created,
				coalesce(max(updated_at), 0) as updated,
				coalesce(max(last_seen_at), 0) as last_seen,
				coalesce(min(mean_dim), 0) as min_dim,
				coalesce(max(mean_dim), 0) as max_dim,
				coalesce(sum(length(mean_vec)), 0) as vector_bytes
			from memories
			where mean_vec is not null
		`).get() as {
			count: number
			created: number
			updated: number
			last_seen: number
			min_dim: number
			max_dim: number
			vector_bytes: number
		}
		const cacheKey = [
			openMemoryDbPath(settings),
			stamp.count,
			stamp.created,
			stamp.updated,
			stamp.last_seen,
			stamp.min_dim,
			stamp.max_dim,
			stamp.vector_bytes,
		].join(":")
		if (projectionCache?.cacheKey === cacheKey) return projectionCache

		const rows = db.prepare(`
			select id, content, primary_sector, tags, created_at, updated_at, last_seen_at, salience, mean_dim, mean_vec
			from memories
			where mean_vec is not null and mean_dim is not null
			order by coalesce(updated_at, created_at, 0) desc, id asc
		`).all() as Array<{
			id: string
			content: string
			primary_sector: string
			tags: string | null
			created_at: number | null
			updated_at: number | null
			last_seen_at: number | null
			salience: number | null
			mean_dim: number
			mean_vec: Buffer
		}>

		if (!rows.length) {
			projectionCache = {
				items: [],
				source: "sqlite",
				method: "pca",
				dimensions: 0,
				generatedAt: Date.now(),
				cacheKey,
			}
			return projectionCache
		}

		const dimensions = rows[0].mean_dim
		const validRows = rows.filter((row) => row.mean_dim === dimensions && row.mean_vec.byteLength >= dimensions * 4)
		const vectors = validRows.map((row) => bufferToVector(row.mean_vec, dimensions))
		const centered = centerVectors(vectors, dimensions)
		const pc1 = powerComponent(centered, dimensions, 1)
		const pc2 = powerComponent(centered, dimensions, 2, pc1)
		const raw = centered.map((vector) => [dot(vector, pc1), dot(vector, pc2)] as const)
		const coords = normalizeCoordinates(raw)
		const neighbors = nearestNeighbors(vectors)

		projectionCache = {
			items: validRows.map((row, index) => ({
				id: row.id,
				content: row.content ?? "",
				primary_sector: row.primary_sector ?? "",
				tags: parseJsonField(row.tags),
				created_at: row.created_at ?? null,
				updated_at: row.updated_at ?? null,
				last_seen_at: row.last_seen_at ?? null,
				salience: row.salience ?? null,
				x: coords[index][0],
				y: coords[index][1],
				neighbors: neighbors[index].map((neighbor) => ({
					id: validRows[neighbor.index].id,
					score: Number(neighbor.score.toFixed(4)),
				})),
			})),
			source: "sqlite",
			method: "pca",
			dimensions,
			generatedAt: Date.now(),
			cacheKey,
		}
		return projectionCache
	} finally {
		db.close()
	}
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.trunc(value)))
}

function bufferToVector(buffer: Buffer, dimensions: number): Float32Array {
	const bytes = buffer.byteLength >= dimensions * 4 ? buffer.subarray(0, dimensions * 4) : buffer
	return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4))
}

function centerVectors(vectors: Float32Array[], dimensions: number): Float32Array[] {
	const mean = new Float64Array(dimensions)
	for (const vector of vectors) {
		for (let i = 0; i < dimensions; i++) mean[i] += vector[i] ?? 0
	}
	for (let i = 0; i < dimensions; i++) mean[i] /= vectors.length
	return vectors.map((vector) => {
		const centered = new Float32Array(dimensions)
		for (let i = 0; i < dimensions; i++) centered[i] = (vector[i] ?? 0) - mean[i]
		return centered
	})
}

function powerComponent(
	centered: Float32Array[],
	dimensions: number,
	seed: number,
	orthogonalTo?: Float32Array,
): Float32Array {
	let v = seededUnitVector(dimensions, seed)
	for (let iteration = 0; iteration < PROJECTION_ITERATIONS; iteration++) {
		let next = multiplyCovariance(centered, v, dimensions)
		if (orthogonalTo) next = subtractProjection(next, orthogonalTo)
		v = normalize(next)
	}
	return orientVector(v)
}

function multiplyCovariance(centered: Float32Array[], vector: Float32Array, dimensions: number): Float32Array {
	const out = new Float32Array(dimensions)
	for (const row of centered) {
		const projection = dot(row, vector)
		for (let i = 0; i < dimensions; i++) out[i] += row[i] * projection
	}
	return out
}

function seededUnitVector(dimensions: number, seed: number): Float32Array {
	const vector = new Float32Array(dimensions)
	for (let i = 0; i < dimensions; i++) vector[i] = Math.sin((i + 1) * (seed * 12.9898 + 78.233))
	return normalize(vector)
}

function subtractProjection(vector: Float32Array, onto: Float32Array): Float32Array {
	const scale = dot(vector, onto)
	const out = new Float32Array(vector.length)
	for (let i = 0; i < vector.length; i++) out[i] = vector[i] - scale * onto[i]
	return out
}

function normalize(vector: Float32Array): Float32Array {
	let norm = 0
	for (const value of vector) norm += value * value
	if (norm <= 1e-12) return vector
	const out = new Float32Array(vector.length)
	const scale = 1 / Math.sqrt(norm)
	for (let i = 0; i < vector.length; i++) out[i] = vector[i] * scale
	return out
}

function orientVector(vector: Float32Array): Float32Array {
	let maxIndex = 0
	for (let i = 1; i < vector.length; i++) {
		if (Math.abs(vector[i]) > Math.abs(vector[maxIndex])) maxIndex = i
	}
	if (vector[maxIndex] >= 0) return vector
	const out = new Float32Array(vector.length)
	for (let i = 0; i < vector.length; i++) out[i] = -vector[i]
	return out
}

function normalizeCoordinates(coords: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
	if (coords.length === 1) return [[0, 0]]
	const xs = coords.map(([x]) => x)
	const ys = coords.map(([, y]) => y)
	const minX = Math.min(...xs)
	const maxX = Math.max(...xs)
	const minY = Math.min(...ys)
	const maxY = Math.max(...ys)
	const spanX = maxX - minX || 1
	const spanY = maxY - minY || 1
	return coords.map(([x, y]) => [
		((x - minX) / spanX) * 2 - 1,
		((y - minY) / spanY) * 2 - 1,
	])
}

function nearestNeighbors(vectors: Float32Array[]): Array<Array<{ index: number; score: number }>> {
	return vectors.map((vector, index) => {
		const scores: Array<{ index: number; score: number }> = []
		for (let candidate = 0; candidate < vectors.length; candidate++) {
			if (candidate === index) continue
			scores.push({ index: candidate, score: cosine(vector, vectors[candidate]) })
		}
		return scores.sort((a, b) => b.score - a.score).slice(0, PROJECTION_NEIGHBORS)
	})
}

function cosine(a: Float32Array, b: Float32Array): number {
	let product = 0
	let normA = 0
	let normB = 0
	const length = Math.min(a.length, b.length)
	for (let i = 0; i < length; i++) {
		product += a[i] * b[i]
		normA += a[i] * a[i]
		normB += b[i] * b[i]
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB)
	return denom ? product / denom : 0
}

function dot(a: Float32Array, b: Float32Array): number {
	let result = 0
	const length = Math.min(a.length, b.length)
	for (let i = 0; i < length; i++) result += a[i] * b[i]
	return result
}
