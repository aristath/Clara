import { join } from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { env } from "$env/dynamic/private"
import { Memory } from "mem0ai/oss"
import pg, { type ClientConfig } from "pg"
import { buildMemoryProjection } from "./memory-projection"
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
} from "./memory-store"
import type { Settings } from "./settings"
import { expandPath, expandSettings, WORKSPACE_DIR } from "./workspace"

type Mem0MemoryItem = {
	id?: string
	memory?: string
	metadata?: Record<string, unknown>
	score?: number
	createdAt?: string
	updatedAt?: string
	user_id?: string
	agent_id?: string
	run_id?: string
}

type Mem0Memory = {
	add(messages: string, config: Record<string, unknown>): Promise<{ results?: Mem0MemoryItem[] }>
	search(query: string, config: Record<string, unknown>): Promise<{ results?: Mem0MemoryItem[] }>
	getAll(config: Record<string, unknown>): Promise<{ results?: Mem0MemoryItem[] }>
	get(id: string): Promise<Mem0MemoryItem | null>
	delete(id: string): Promise<unknown>
}

type ClosableMem0Runtime = Mem0Memory & {
	vectorStore?: { close?: () => unknown }
	_entityStore?: { close?: () => unknown }
	db?: { close?: () => unknown }
}

type PgClientLike = {
	connect(): Promise<void>
	query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>
	end(): Promise<void>
}

type PgSearchRow = {
	id?: string
	payload?: unknown
	similarity?: number | string | null
}

type PgRecordRow = {
	id?: string
	payload?: unknown
}

type PgStatsRow = {
	total?: number | string
	recent?: number | string
}

type PgProjectionStampRow = {
	count?: number | string
	created?: string | null
	updated?: string | null
	min_dim?: number | string | null
	max_dim?: number | string | null
	vector_bytes?: number | string | null
	max_id?: string | null
}

type PgProjectionRow = {
	id?: string
	payload?: unknown
	vector?: string | null
}

type EmbeddingResponse = {
	data?: Array<{ embedding?: unknown }>
}

const DEFAULT_COLLECTION = "assistant_memories"
const DEFAULT_USER_ID = "assistant"
const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small"
const DEFAULT_EMBEDDING_DIMS = 1536
const DEFAULT_VECTOR_STORE_PROVIDER = "pgvector"
const DEFAULT_PG_HOST = "127.0.0.1"
const DEFAULT_PG_PORT = 5432
const DEFAULT_PG_DATABASE = "assistant_memories"
const DEFAULT_PG_USER = "assistant"
const MAX_GET_ALL = 10_000
const MAX_PROJECTION_ROWS = 2_000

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
		const result = await this.withMem0Memory((memory) => memory.add(content, {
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
		const memory = await this.withMem0Memory((client) => client.get(id))
		return memory ? toRecord(memory) : null
	}

	async reinforce(): Promise<void> {
		// Mem0's public OSS JS API does not expose salience/reinforcement metadata.
	}

	async delete(id: string): Promise<void> {
		if (this.config().vectorStoreProvider === "pgvector") return this.deletePgvector(id)
		await this.withMem0Memory((memory) => memory.delete(id))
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
		const result = await this.withMem0Memory((memory) => memory.search(text, {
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
		const embedding = await this.embedText(query)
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

	private async embedText(text: string): Promise<number[]> {
		const config = this.config()
		const body: Record<string, unknown> = {
			model: config.embeddingModel,
			input: text,
		}
		if (config.embeddingDims) body.dimensions = config.embeddingDims
		const headers: Record<string, string> = { "Content-Type": "application/json" }
		if (config.embeddingApiKey !== undefined) headers.Authorization = `Bearer ${config.embeddingApiKey}`
		const response = await fetch(`${embeddingBaseUrl(config)}/embeddings`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		})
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
		const result = await this.withMem0Memory((memory) => memory.getAll({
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

	private async withMem0Memory<T>(operation: (memory: Mem0Memory) => Promise<T>): Promise<T> {
		const memory = this.memoryFactory(mem0Config(this.normalized))
		try {
			return await operation(memory)
		} finally {
			await closeMem0Memory(memory)
		}
	}
}

interface NormalizedMem0Config {
	userId: string
	collectionName: string
	vectorStoreProvider: string
	vectorStoreConfig: Record<string, unknown>
	vectorDbPath?: string
	historyDbPath?: string
	disableHistory: boolean
	infer: boolean
	embeddingModel: string
	embeddingBaseUrl?: string
	embeddingApiKey?: string
	embeddingDims?: number
	llmModel: string
	llmBaseUrl?: string
	llmApiKey?: string
	duplicateThreshold: number
}

function normalizeMem0Config(settings: Settings): NormalizedMem0Config {
	const expanded = expandSettings(settings)
	const workspace = expanded.workspace || WORKSPACE_DIR
	const raw = expanded.memoryStore?.mem0 ?? {}
	const vectorStoreProvider = (raw.vectorStoreProvider?.trim() || env.MEM0_VECTOR_STORE || DEFAULT_VECTOR_STORE_PROVIDER).toLowerCase()
	const vectorStoreConfig = isRecord(raw.vectorStoreConfig) ? raw.vectorStoreConfig : {}
	const embeddingDims = raw.embeddingDims ?? intFromEnv(env.MEM0_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS
	const vectorDbPath = raw.vectorDbPath
		? expandPath(raw.vectorDbPath, workspace)
		: vectorStoreProvider === "memory"
			? expandPath(join(workspace, "mem0-vectors.db"), workspace)
			: undefined
	const historyDbPath = raw.historyDbPath
		? expandPath(raw.historyDbPath, workspace)
		: raw.disableHistory === false
			? expandPath(join(workspace, "mem0-history.db"), workspace)
			: undefined
	return {
		userId: raw.userId?.trim() || env.MEM0_USER_ID || DEFAULT_USER_ID,
		collectionName: raw.collectionName?.trim() || env.MEM0_COLLECTION || DEFAULT_COLLECTION,
		vectorStoreProvider,
		vectorStoreConfig,
		vectorDbPath,
		historyDbPath,
		disableHistory: raw.disableHistory !== false,
		infer: raw.infer === true,
		embeddingModel: raw.embeddingModel?.trim() || env.MEM0_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
		embeddingBaseUrl: raw.embeddingBaseUrl?.trim() || env.MEM0_EMBEDDING_BASE_URL || undefined,
		embeddingApiKey: raw.embeddingApiKey ?? env.MEM0_EMBEDDING_API_KEY ?? env.OPENAI_API_KEY,
		embeddingDims,
		llmModel: raw.llmModel?.trim() || settings.defaultModel || env.MEM0_LLM_MODEL || "gpt-5-mini",
		llmBaseUrl: raw.llmBaseUrl?.trim() || settings.llmBaseUrl || env.MEM0_LLM_BASE_URL || undefined,
		llmApiKey: raw.llmApiKey ?? settings.llmApiKey ?? env.MEM0_LLM_API_KEY ?? env.OPENAI_API_KEY,
		duplicateThreshold: clampNumber(raw.duplicateThreshold ?? 0.9, 0, 1),
	}
}

function mem0Config(config: NormalizedMem0Config): Record<string, unknown> {
	const vectorStoreConfig = normalizedVectorStoreConfig(config)
	const historyStore = config.disableHistory
		? undefined
		: {
			provider: "sqlite",
			config: {
				historyDbPath: config.historyDbPath,
			},
		}
	return compactUndefined({
		embedder: {
			provider: "openai",
			config: {
				apiKey: config.embeddingApiKey,
				model: config.embeddingModel,
				baseURL: config.embeddingBaseUrl,
				embeddingDims: config.embeddingDims,
			},
		},
		vectorStore: {
			provider: config.vectorStoreProvider,
			config: vectorStoreConfig,
		},
		llm: {
			provider: "openai",
			config: {
				apiKey: config.llmApiKey,
				model: config.llmModel,
				baseURL: config.llmBaseUrl,
			},
		},
		disableHistory: config.disableHistory,
		historyStore,
		historyDbPath: config.historyDbPath,
	})
}

function normalizedVectorStoreConfig(config: NormalizedMem0Config): Record<string, unknown> {
	if (config.vectorStoreProvider === "pgvector") {
		const raw = config.vectorStoreConfig
		return {
			...raw,
			host: stringField(raw.host) || env.MEM0_PGVECTOR_HOST || env.PGHOST || DEFAULT_PG_HOST,
			port: numberField(raw.port) ?? intFromEnv(env.MEM0_PGVECTOR_PORT) ?? intFromEnv(env.PGPORT) ?? DEFAULT_PG_PORT,
			dbname: stringField(raw.dbname) || stringField(raw.database) || env.MEM0_PGVECTOR_DATABASE || env.PGDATABASE || DEFAULT_PG_DATABASE,
			user: stringField(raw.user) || env.MEM0_PGVECTOR_USER || env.PGUSER || DEFAULT_PG_USER,
			password: stringField(raw.password) || env.MEM0_PGVECTOR_PASSWORD || env.PGPASSWORD || "",
			collectionName: config.collectionName,
			dimension: config.embeddingDims,
			embeddingModelDims: config.embeddingDims,
		}
	}
	return {
		...config.vectorStoreConfig,
		collectionName: config.collectionName,
		dbPath: config.vectorDbPath,
		dimension: config.embeddingDims,
	}
}

function createMem0Memory(config: Record<string, unknown>): Mem0Memory {
	return new Memory(config) as Mem0Memory
}

function createPgClient(config: ClientConfig): PgClientLike {
	const { Client } = pg
	return new Client(config) as PgClientLike
}

function toRecord(item: Mem0MemoryItem): MemoryRecord {
	const metadata = isRecord(item.metadata) ? item.metadata : {}
	return {
		id: String(item.id ?? ""),
		content: String(item.memory ?? ""),
		primary_sector: stringField(metadata.primary_sector ?? metadata.sector),
		tags: metadata.tags ?? null,
		metadata,
		created_at: toMillis(item.createdAt),
		updated_at: toMillis(item.updatedAt),
		last_seen_at: toMillis(metadata.last_seen_at ?? metadata.lastSeenAt),
		salience: numberField(metadata.salience),
		decay_lambda: numberField(metadata.decay_lambda),
		version: numberField(metadata.version),
	}
}

function toPgvectorRecord(row: PgRecordRow): MemoryRecord {
	const payload = isRecord(row.payload) ? row.payload : {}
	const metadata = publicMem0Metadata(payload)
	return {
		id: String(row.id ?? ""),
		content: stringField(payload.data),
		primary_sector: stringField(metadata.primary_sector ?? metadata.sector),
		tags: metadata.tags ?? null,
		metadata,
		created_at: toMillis(payload.createdAt),
		updated_at: toMillis(payload.updatedAt),
		last_seen_at: toMillis(metadata.last_seen_at ?? metadata.lastSeenAt),
		salience: numberField(metadata.salience),
		decay_lambda: numberField(metadata.decay_lambda),
		version: numberField(metadata.version),
	}
}

function toPgvectorSearchMatch(row: PgSearchRow, similarityEligible: boolean): MemorySearchMatch {
	const record = toPgvectorRecord(row)
	const similarity = normalizedSimilarity(row.similarity)
	return {
		...record,
		relevance: similarity,
		similarity: similarityEligible ? similarity : null,
	}
}

function toSearchMatch(item: Mem0MemoryItem, similarityEligible: boolean): MemorySearchMatch {
	const relevance = typeof item.score === "number" ? item.score : null
	return {
		...toRecord(item),
		relevance,
		similarity: similarityEligible && relevance !== null && relevance >= 0 && relevance <= 1 ? relevance : null,
	}
}

function toMillis(value: unknown): number | null {
	if (typeof value !== "string" || !value.trim()) return null
	const time = Date.parse(value)
	return Number.isFinite(time) ? time : null
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.trunc(value)))
}

function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeStoreMetadata(input: MemoryStoreInput): Record<string, unknown> {
	const metadata = { ...(input.metadata ?? {}) }
	if (input.tags?.length && metadata.tags === undefined) metadata.tags = input.tags
	return metadata
}

function stringField(value: unknown): string {
	return typeof value === "string" ? value : ""
}

function numberField(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value)
		return Number.isFinite(parsed) ? parsed : null
	}
	return null
}

function normalizedSimilarity(value: unknown): number {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
	if (!Number.isFinite(parsed)) return 0
	return clampNumber(parsed, 0, 1)
}

function publicMem0Metadata(payload: Record<string, unknown>): Record<string, unknown> {
	const metadata: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(payload)) {
		if (!MEM0_INTERNAL_METADATA_KEYS.has(key)) metadata[key] = value
	}
	return metadata
}

function intFromEnv(value: string | undefined): number | undefined {
	if (!value) return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) ? Math.floor(parsed) : undefined
}

function pgConnectionLabel(config: Record<string, unknown>): string {
	const host = stringField(config.host) || DEFAULT_PG_HOST
	const port = numberField(config.port) ?? DEFAULT_PG_PORT
	const dbname = stringField(config.dbname) || DEFAULT_PG_DATABASE
	const user = stringField(config.user) || DEFAULT_PG_USER
	return `postgresql://${user}@${host}:${port}/${dbname}`
}

function pgClientConfig(config: Record<string, unknown>): ClientConfig {
	return {
		database: stringField(config.dbname) || DEFAULT_PG_DATABASE,
		user: stringField(config.user) || DEFAULT_PG_USER,
		password: stringField(config.password),
		host: stringField(config.host) || DEFAULT_PG_HOST,
		port: numberField(config.port) ?? DEFAULT_PG_PORT,
	}
}

function embeddingBaseUrl(config: NormalizedMem0Config): string {
	return (config.embeddingBaseUrl?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "")
}

function pgIdentifier(name: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid pgvector collection name: ${name}`)
	return `"${name.toLowerCase()}"`
}

function pgJsonKey(key: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid pgvector filter key: ${key}`)
	return `'${key}'`
}

function pgVectorLiteral(vector: number[]): string {
	if (!vector.length) throw new Error("Cannot query pgvector with an empty embedding")
	if (vector.some((value) => !Number.isFinite(value))) throw new Error("Cannot query pgvector with non-finite embedding values")
	return `[${vector.join(",")}]`
}

function parsePgVector(value: unknown): Float32Array | null {
	if (typeof value !== "string") return null
	const trimmed = value.trim()
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null
	const body = trimmed.slice(1, -1).trim()
	if (!body) return null
	const numbers = body.split(",").map((part) => Number(part.trim()))
	if (numbers.some((number) => !Number.isFinite(number))) return null
	return new Float32Array(numbers)
}

function lemmatizeForSearch(content: string): string {
	return content
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^a-z0-9]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
}

async function closeMem0Memory(memory: Mem0Memory): Promise<void> {
	const runtime = memory as ClosableMem0Runtime
	await Promise.allSettled([
		closeMaybe(runtime._entityStore),
		closeMaybe(runtime.vectorStore),
		closeMaybe(runtime.db),
	])
}

async function closeMaybe(resource: { close?: () => unknown } | undefined): Promise<void> {
	if (typeof resource?.close !== "function") return
	await resource.close()
}

function isMissingPgvectorStore(error: unknown): boolean {
	return isRecord(error) && (error.code === "42P01" || error.code === "3D000")
}

function compactUndefined<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => compactUndefined(item)) as T
	if (!isRecord(value)) return value
	const cleaned: Record<string, unknown> = {}
	for (const [key, child] of Object.entries(value)) {
		if (child !== undefined) cleaned[key] = compactUndefined(child)
	}
	return cleaned as T
}

const MEM0_INTERNAL_METADATA_KEYS = new Set([
	"user_id",
	"agent_id",
	"run_id",
	"hash",
	"data",
	"createdAt",
	"updatedAt",
	"textLemmatized",
	"attributedTo",
])
