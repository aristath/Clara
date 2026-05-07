import { createHash, randomUUID } from "node:crypto"
import type { ClientConfig } from "pg"
import { buildMemoryProjection } from "./projection"
import { withAbortTimeout, withTimeout } from "../core/timeout"
import {
	embeddingBaseUrl,
	mem0Config,
	normalizeMem0Config,
	normalizedVectorStoreConfig,
	pgClientConfig,
	pgConnectionLabel,
} from "./mem0/config"
import { closeMem0Memory, createMem0Memory, createPgClient } from "./mem0/runtime"
import type {
	EmbeddingResponse,
	Mem0Memory,
	Mem0MemoryItem,
	NormalizedMem0Config,
	PgClientLike,
	PgProjectionRow,
	PgProjectionStampRow,
	PgRecordRow,
	PgSearchRow,
	PgStatsRow,
} from "./mem0/types"
import {
	clampInt,
	isMissingPgvectorStore,
	isRecord,
	lemmatizeForSearch,
	normalizeStoreMetadata,
	numberField,
	parsePgVector,
	pgIdentifier,
	pgJsonKey,
	pgVectorLiteral,
	publicMem0Metadata,
	stringField,
	toMillis,
	toPgvectorRecord,
	toPgvectorSearchMatch,
	toRecord,
	toSearchMatch,
} from "./mem0/utils"
import type {
	MemoryListOptions,
	MemoryListResult,
	MemoryProjection,
	MemoryRecord,
	MemorySearchMatch,
	MemorySearchOptions,
	MemoryStats,
	MemoryStore,
	MemoryStoreDiagnostics,
	MemoryStoreInput,
	MemoryStoreResult,
} from "./store"
import type { Settings } from "$lib/types/settings"
const MAX_GET_ALL = 10_000
const MAX_PROJECTION_ROWS = 2_000
const DEFAULT_MEM0_OPERATION_TIMEOUT_MS = 30_000

let mem0ProjectionCache: MemoryProjection | null = null

export class Mem0MemoryStore implements MemoryStore {
	readonly backend = "mem0"
	private readonly normalized: NormalizedMem0Config

	constructor(
		settings: Settings,
		private readonly memoryFactory: (config: Record<string, unknown>) => Mem0Memory = createMem0Memory,
		private readonly pgClientFactory: (config: ClientConfig) => PgClientLike = createPgClient,
	) {
		this.normalized = normalizeMem0Config(settings)
	}

	async stats(): Promise<MemoryStats> {
		if (this.config().vectorStoreProvider === "pgvector") return this.statsPgvector()
		const memories = await this.getAllRecords(MAX_GET_ALL)
		const now = Date.now()
		return {
			totalMemories: memories.length,
			recentMemories: memories.filter((memory) => {
				const timestamp = toMillis(memory.createdAt)
				return timestamp !== null && timestamp > now - 86_400_000
			}).length,
			source: this.backend,
		}
	}

	async list(options: MemoryListOptions): Promise<MemoryListResult> {
		const limit = clampInt(options.limit, 1, 100, 25)
		const offset = Math.max(0, options.offset ?? 0)
		if (this.config().vectorStoreProvider === "pgvector" && !options.query?.trim()) {
			return this.listPgvector({ limit, offset, sector: options.sector })
		}
		const matches = options.query?.trim()
			? await this.search(options.query, { limit: limit + offset, sector: options.sector })
			: (await this.getAllRecords(Math.max(MAX_GET_ALL, limit + offset))).map((record) => toRecord(record))
		return {
			items: matches.slice(offset, offset + limit),
			total: matches.length,
			source: this.backend,
		}
	}

	async search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		return this.query(query, options, false)
	}

	async searchSimilar(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		return this.query(query, options, true)
	}

	async store(input: MemoryStoreInput): Promise<MemoryStoreResult> {
		const content = input.content.trim()
		if (!content) throw new Error("Mem0 content is required")
		const metadata = normalizeStoreMetadata(input)
		const userId = input.userId?.trim() || this.config().userId
		if (this.config().vectorStoreProvider === "pgvector" && !this.config().infer) {
			return this.storePgvector(content, metadata, userId)
		}
		const result = await this.withMem0Memory("Mem0 store", undefined, (memory) => memory.add(content, {
			userId: input.userId?.trim() || this.config().userId,
			metadata,
			infer: this.config().infer,
		}))
		const first = Array.isArray(result.results) ? result.results[0] : null
		if (!first?.id) throw new Error("Mem0 store response did not include an id")
		return {
			id: String(first?.id ?? ""),
			content: typeof first?.memory === "string" ? first.memory : content,
			user_id: userId,
		}
	}

	async get(id: string): Promise<MemoryRecord | null> {
		if (this.config().vectorStoreProvider === "pgvector") return this.getPgvector(id)
		const memory = await this.withMem0Memory("Mem0 get", undefined, (client) => client.get(id))
		return memory ? toRecord(memory) : null
	}

	async reinforce(): Promise<void> {
		// Mem0's public OSS JS API does not expose salience/reinforcement metadata.
	}

	async delete(id: string): Promise<void> {
		if (this.config().vectorStoreProvider === "pgvector") return this.deletePgvector(id)
		await this.withMem0Memory("Mem0 delete", undefined, (memory) => memory.delete(id))
	}

	async projection(): Promise<MemoryProjection> {
		const config = this.config()
		if (config.vectorStoreProvider !== "pgvector") {
			return {
				items: [],
				source: this.backend,
				method: "unsupported",
				dimensions: 0,
				generatedAt: Date.now(),
				cacheKey: `${this.backend}:${config.vectorStoreProvider}:unsupported`,
			}
		}
		return this.projectPgvector()
	}

	diagnostics(): MemoryStoreDiagnostics {
		const config = this.config()
		return {
			backend: this.backend,
			baseUrl: config.vectorStoreProvider === "pgvector" ? pgConnectionLabel(normalizedVectorStoreConfig(config)) : undefined,
			dbPath: config.vectorStoreProvider === "memory" ? config.vectorDbPath : undefined,
			duplicateThreshold: config.duplicateThreshold,
		}
	}

	private async query(query: string, options: MemorySearchOptions, forDedup: boolean): Promise<MemorySearchMatch[]> {
		const text = query.trim()
		if (!text) return []
		if (this.config().vectorStoreProvider === "pgvector") return this.queryPgvector(text, options, forDedup)
		const minSimilarity = forDedup ? options.minSimilarity ?? this.config().duplicateThreshold : undefined
		const result = await this.withMem0Memory("Mem0 search", options.timeoutMs, (memory) => memory.search(text, {
			topK: clampInt(options.limit, 1, 20, 5),
			threshold: minSimilarity,
			filters: this.filters(options),
		}))
		const items = Array.isArray(result.results) ? result.results : []
		return items.map((item) => toSearchMatch(item, forDedup))
	}

	private async statsPgvector(): Promise<MemoryStats> {
		const config = this.config()
		const client = this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(config)))
		try {
			await client.connect()
			const cutoff = new Date(Date.now() - 86_400_000).toISOString()
			const result = await client.query<PgStatsRow>(`
				SELECT
					COUNT(*)::int AS total,
					COUNT(*) FILTER (WHERE COALESCE(payload->>'createdAt', '') > $2)::int AS recent
				FROM ${pgIdentifier(config.collectionName)}
				WHERE payload->>'user_id' = $1
			`, [config.userId, cutoff])
			const row = result.rows[0] ?? {}
			return {
				totalMemories: numberField(row.total) ?? 0,
				recentMemories: numberField(row.recent) ?? 0,
				source: this.backend,
			}
		} catch (error) {
			if (isMissingPgvectorStore(error)) return { totalMemories: 0, recentMemories: 0, source: this.backend }
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async listPgvector(options: { limit: number; offset: number; sector?: string }): Promise<MemoryListResult> {
		const config = this.config()
		const client = this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(config)))
		const params: unknown[] = [config.userId]
		const conditions = ["payload->>'user_id' = $1"]
		if (options.sector?.trim()) {
			params.push(options.sector.trim())
			conditions.push(`payload->>'primary_sector' = $${params.length}`)
		}
		const where = `WHERE ${conditions.join(" AND ")}`
		params.push(options.limit, options.offset)
		try {
			await client.connect()
			const [listResult, countResult] = await Promise.all([
				client.query<PgRecordRow>(`
					SELECT id::text AS id, payload
					FROM ${pgIdentifier(config.collectionName)}
					${where}
					ORDER BY COALESCE(payload->>'updatedAt', payload->>'createdAt', '') DESC, id::text ASC
					LIMIT $${params.length - 1} OFFSET $${params.length}
				`, params),
				client.query<{ count?: number | string }>(`
					SELECT COUNT(*)::int AS count
					FROM ${pgIdentifier(config.collectionName)}
					${where}
				`, params.slice(0, -2)),
			])
			return {
				items: listResult.rows.map(toPgvectorRecord).filter((record) => record.content.trim().length > 0),
				total: numberField(countResult.rows[0]?.count) ?? 0,
				source: this.backend,
			}
		} catch (error) {
			if (isMissingPgvectorStore(error)) return { items: [], total: 0, source: this.backend }
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async queryPgvector(query: string, options: MemorySearchOptions, forDedup: boolean): Promise<MemorySearchMatch[]> {
		// mem0ai 3.0.2 pgvector reports cosine distance as "score"; query directly so app-level relevance and dedup similarity stay normalized.
		const config = this.config()
		const limit = clampInt(options.limit, 1, 20, 5)
		const minSimilarity = forDedup ? options.minSimilarity ?? config.duplicateThreshold : undefined
		const embedding = await this.embedText(query, options.timeoutMs)
		const vectorStoreConfig = normalizedVectorStoreConfig(config)
		const filters = this.filters(options)
		const params: unknown[] = [pgVectorLiteral(embedding)]
		const conditions: string[] = []

		for (const [key, value] of Object.entries(filters)) {
			params.push(value)
			conditions.push(`payload->>${pgJsonKey(key)} = $${params.length}`)
		}
		if (minSimilarity !== undefined) {
			params.push(minSimilarity)
			conditions.push(`1 - (vector <=> $1::vector) >= $${params.length}`)
		}
		params.push(limit)

		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""
		const sql = `
			SELECT id::text AS id, payload, 1 - (vector <=> $1::vector) AS similarity
			FROM ${pgIdentifier(config.collectionName)}
			${where}
			ORDER BY vector <=> $1::vector ASC
			LIMIT $${params.length}
		`
		const client = this.pgClientFactory(pgClientConfig(vectorStoreConfig))
		try {
			await client.connect()
			const result = await client.query<PgSearchRow>(sql, params)
			return result.rows
				.map((row) => toPgvectorSearchMatch(row, forDedup))
				.filter((match) => match.content.trim().length > 0)
		} catch (error) {
			if (isMissingPgvectorStore(error)) return []
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async storePgvector(content: string, metadata: Record<string, unknown>, userId: string): Promise<MemoryStoreResult> {
		const config = this.config()
		const id = randomUUID()
		const now = new Date().toISOString()
		const payload = {
			...metadata,
			data: content,
			hash: createHash("md5").update(content).digest("hex"),
			textLemmatized: lemmatizeForSearch(content),
			user_id: userId,
			createdAt: now,
			updatedAt: now,
		}
		const embedding = await this.embedText(content)
		const client = this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(config)))
		try {
			await client.connect()
			await client.query(`
				INSERT INTO ${pgIdentifier(config.collectionName)} (id, vector, payload)
				VALUES ($1, $2::vector, $3::jsonb)
			`, [id, pgVectorLiteral(embedding), payload])
			return { id, content, user_id: userId }
		} catch (error) {
			if (isMissingPgvectorStore(error)) throw new Error(`Mem0 pgvector collection is not available: ${config.collectionName}`)
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async getPgvector(id: string): Promise<MemoryRecord | null> {
		const config = this.config()
		const client = this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(config)))
		try {
			await client.connect()
			const result = await client.query<PgRecordRow>(`
				SELECT id::text AS id, payload
				FROM ${pgIdentifier(config.collectionName)}
				WHERE id = $1 AND payload->>'user_id' = $2
			`, [id, config.userId])
			const row = result.rows[0]
			return row ? toPgvectorRecord(row) : null
		} catch (error) {
			if (isMissingPgvectorStore(error)) return null
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async deletePgvector(id: string): Promise<void> {
		const config = this.config()
		const client = this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(config)))
		try {
			await client.connect()
			await client.query(`
				DELETE FROM ${pgIdentifier(config.collectionName)}
				WHERE id = $1 AND payload->>'user_id' = $2
			`, [id, config.userId])
		} catch (error) {
			if (!isMissingPgvectorStore(error)) throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async projectPgvector(): Promise<MemoryProjection> {
		const config = this.config()
		const vectorStoreConfig = normalizedVectorStoreConfig(config)
		const table = pgIdentifier(config.collectionName)
		const userId = config.userId
		const client = this.pgClientFactory(pgClientConfig(vectorStoreConfig))
		try {
			await client.connect()
			const stamp = (await client.query<PgProjectionStampRow>(`
				SELECT
					COUNT(*)::int AS count,
					COALESCE(MAX(payload->>'createdAt'), '') AS created,
					COALESCE(MAX(payload->>'updatedAt'), '') AS updated,
					COALESCE(MIN(vector_dims(vector)), 0)::int AS min_dim,
					COALESCE(MAX(vector_dims(vector)), 0)::int AS max_dim,
					COALESCE(SUM(octet_length(vector::text)), 0)::bigint AS vector_bytes,
					COALESCE(MAX(id::text), '') AS max_id
				FROM ${table}
				WHERE vector IS NOT NULL AND payload->>'user_id' = $1
			`, [userId])).rows[0]
			const cacheKey = [
				this.backend,
				config.collectionName,
				userId,
				numberField(stamp?.count) ?? 0,
				stringField(stamp?.created),
				stringField(stamp?.updated),
				numberField(stamp?.min_dim) ?? 0,
				numberField(stamp?.max_dim) ?? 0,
				numberField(stamp?.vector_bytes) ?? 0,
				stringField(stamp?.max_id),
			].join(":")
			if (mem0ProjectionCache?.cacheKey === cacheKey) return mem0ProjectionCache

			const rows = (await client.query<PgProjectionRow>(`
				SELECT id::text AS id, payload, vector::text AS vector
				FROM ${table}
				WHERE vector IS NOT NULL AND payload->>'user_id' = $1
				ORDER BY COALESCE(payload->>'updatedAt', payload->>'createdAt', '') DESC, id::text ASC
				LIMIT $2
			`, [userId, MAX_PROJECTION_ROWS])).rows
			mem0ProjectionCache = buildMemoryProjection(
				rows.flatMap((row) => {
					const vector = parsePgVector(row.vector)
					if (!vector) return []
					const payload = isRecord(row.payload) ? row.payload : {}
					const metadata = publicMem0Metadata(payload)
					return [{
						id: String(row.id ?? ""),
						content: stringField(payload.data),
						primary_sector: stringField(metadata.primary_sector ?? metadata.sector),
						tags: metadata.tags ?? null,
						created_at: toMillis(payload.createdAt),
						updated_at: toMillis(payload.updatedAt),
						last_seen_at: toMillis(metadata.last_seen_at ?? metadata.lastSeenAt),
						salience: numberField(metadata.salience),
						vector,
					}]
				}),
				{ source: this.backend, cacheKey },
			)
			return mem0ProjectionCache
		} catch (error) {
			if (isMissingPgvectorStore(error)) {
				return buildMemoryProjection([], {
					source: this.backend,
					cacheKey: `${this.backend}:${config.collectionName}:${userId}:missing`,
				})
			}
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private async embedText(text: string, timeoutMs?: number): Promise<number[]> {
		const config = this.config()
		const body: Record<string, unknown> = {
			model: config.embeddingModel,
			input: text,
		}
		if (config.embeddingDims) body.dimensions = config.embeddingDims
		const headers: Record<string, string> = { "Content-Type": "application/json" }
		if (config.embeddingApiKey !== undefined) headers.Authorization = `Bearer ${config.embeddingApiKey}`
		const response = await withAbortTimeout("Mem0 embedding request", timeoutMs, DEFAULT_MEM0_OPERATION_TIMEOUT_MS, (signal) => fetch(`${embeddingBaseUrl(config)}/embeddings`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal,
		}))
		const responseText = await response.text()
		if (!response.ok) throw new Error(`Mem0 embedding request failed with ${response.status}: ${responseText.slice(0, 500)}`)
		const payload = JSON.parse(responseText) as EmbeddingResponse
		const embedding = payload.data?.[0]?.embedding
		if (!Array.isArray(embedding)) throw new Error("Mem0 embedding response did not include data[0].embedding")
		const vector = embedding.map((value) => Number(value))
		if (vector.some((value) => !Number.isFinite(value))) throw new Error("Mem0 embedding response included a non-numeric vector value")
		if (config.embeddingDims && vector.length !== config.embeddingDims) {
			throw new Error(`Mem0 embedding dimension mismatch: got ${vector.length}, expected ${config.embeddingDims}`)
		}
		return vector
	}

	private async getAllRecords(limit: number): Promise<Mem0MemoryItem[]> {
		const result = await this.withMem0Memory("Mem0 getAll", undefined, (memory) => memory.getAll({
			topK: limit,
			filters: this.filters(),
		}))
		return Array.isArray(result.results) ? result.results : []
	}

	private filters(options: MemorySearchOptions = {}): Record<string, string> {
		const filters: Record<string, string> = { user_id: this.config().userId }
		if (options.sector?.trim()) filters.primary_sector = options.sector.trim()
		return filters
	}

	private config(): NormalizedMem0Config {
		return this.normalized
	}

	private async withMem0Memory<T>(
		label: string,
		timeoutMs: number | undefined,
		operation: (memory: Mem0Memory) => Promise<T>,
	): Promise<T> {
		const memory = this.memoryFactory(mem0Config(this.normalized))
		try {
			return await withTimeout(label, timeoutMs, DEFAULT_MEM0_OPERATION_TIMEOUT_MS, () => operation(memory))
		} finally {
			await closeMem0Memory(memory)
		}
	}
}
