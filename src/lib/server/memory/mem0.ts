import {
	mem0MemoryConfig,
	normalizeMem0Config,
	normalizedVectorStoreConfig,
	pgClientConfig,
	pgConnectionLabel,
} from "./mem0/config"
import { Mem0PgvectorInspector } from "./mem0/pgvector-inspector"
import { createPgClient } from "./mem0/runtime"
import { clampInt, clampNumber, isRecord, numberField, pgIdentifier, toMillis, toPgvectorRecord } from "./mem0/utils"
import type { NormalizedMem0Config, PgClientFactory, PgRecordRow } from "./mem0/types"
import { normalizeMemoryStoreMetadata } from "./provenance"
import type {
	MemoryListOptions,
	MemoryListResult,
	MemoryIdQueryOptions,
	MemoryRecord,
	MemorySearchMatch,
	MemorySearchOptions,
	MemoryStats,
	MemoryStore,
	MemoryStoreDiagnostics,
	MemoryStoreInput,
	MemoryStoreResult,
	MemoryStoreUpdateInput,
} from "./store"
import type { Settings } from "$lib/types/settings"
import { Memory, type MemoryConfig, type MemoryItem, type SearchResult } from "mem0ai/oss"

export interface Mem0Client {
	add(
		messages: string,
		config: { userId: string; metadata?: Record<string, unknown>; infer?: boolean },
	): Promise<SearchResult>
	get(memoryId: string): Promise<MemoryItem | null>
	search(
		query: string,
		config: { topK?: number; threshold?: number; filters?: Record<string, unknown> },
	): Promise<SearchResult>
	update(memoryId: string, data: string): Promise<{ message: string }>
	delete(memoryId: string): Promise<{ message: string }>
}

export type Mem0ClientFactory = (config: Partial<MemoryConfig>) => Mem0Client

const DEFAULT_SEARCH_TIMEOUT_MS = 30_000

export class Mem0MemoryStore implements MemoryStore {
	readonly backend = "mem0"
	private readonly normalized: NormalizedMem0Config
	private readonly inspector: Mem0PgvectorInspector
	private readonly mem0ClientFactory: Mem0ClientFactory
	private readonly pgClientFactory: PgClientFactory
	private client?: Mem0Client

	constructor(
		settings: Settings,
		pgClientFactory: PgClientFactory = createPgClient,
		mem0ClientFactory: Mem0ClientFactory = (config) => new Memory(config),
	) {
		this.normalized = normalizeMem0Config(settings)
		this.pgClientFactory = pgClientFactory
		this.inspector = new Mem0PgvectorInspector(this.normalized, pgClientFactory, this.backend)
		this.mem0ClientFactory = mem0ClientFactory
	}

	async stats(): Promise<MemoryStats> {
		return this.inspector.stats()
	}

	async list(options: MemoryListOptions): Promise<MemoryListResult> {
		const limit = clampInt(options.limit, 1, 100, 25)
		const offset = clampInt(options.offset, 0, Number.MAX_SAFE_INTEGER, 0)
		if (!options.query?.trim()) {
			return this.inspector.list({ limit, offset, filters: options.filters })
		}
		const matches = await this.inspector.searchSimilar(options.query, {
			limit: limit + offset,
			filters: options.filters,
			minSimilarity: 0,
		})
		return { items: matches.slice(offset, offset + limit), total: matches.length, source: this.backend }
	}

	async search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		const text = query.trim()
		if (!text) return []
		const result = await withTimeout(
			"Mem0 memory search",
			options.timeoutMs,
			this.withMem0((client) =>
				client.search(text, {
					topK: clampInt(options.limit, 1, 20, 5),
					filters: this.filters(options),
				}),
			),
		)
		return result.results
			.map((item) => toMemorySearchMatch(item, false))
			.filter((match) => match.content.trim().length > 0)
	}

	async searchSimilar(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		const text = query.trim()
		if (!text) return []
		return this.inspector.searchSimilar(text, options)
	}

	async queryIds(options: MemoryIdQueryOptions = {}): Promise<string[]> {
		return this.inspector.queryIds(options)
	}

	async store(input: MemoryStoreInput): Promise<MemoryStoreResult> {
		const content = input.content.trim()
		if (!content) throw new Error("Mem0 memory content is required")
		const metadata = normalizeMemoryStoreMetadata(input) ?? {}
		const result = await this.withMem0((client) =>
			client.add(content, {
				userId: this.config().userId,
				metadata,
				infer: this.config().infer,
			}),
		)
		const memory = result.results[0]
		if (!memory?.id) throw new Error("Mem0 did not return a stored memory ID")
		return {
			id: memory.id,
			content: memory.memory || content,
			user_id: this.config().userId,
		}
	}

	async get(id: string): Promise<MemoryRecord | null> {
		const memory = await this.withMem0((client) => client.get(id))
		if (!memory || memoryUserId(memory) !== this.config().userId) return null
		return toMemoryRecord(memory)
	}

	async update(id: string, input: MemoryStoreUpdateInput): Promise<MemoryRecord | null> {
		const existing = await this.get(id)
		if (!existing) return null
		const content = input.content === undefined ? existing.content : input.content.trim()
		if (!content) throw new Error("Mem0 memory content is required")
		const metadata = updatedRecordMetadata(existing, input)
		await this.withMem0((client) => updateMem0Memory(client, id, content, metadata))
		return (await this.get(id)) ?? { ...existing, content, metadata, tags: metadata.tags ?? existing.tags }
	}

	async reinforce(id: string, boost?: number): Promise<void> {
		return this.inspector.reinforce(id, boost)
	}

	async delete(id: string): Promise<void> {
		const memory = await this.get(id)
		if (!memory) return
		await this.withMem0((client) => client.delete(id))
	}

	diagnostics(): MemoryStoreDiagnostics {
		const config = this.config()
		return {
			backend: this.backend,
			baseUrl: pgConnectionLabel(normalizedVectorStoreConfig(config)),
			duplicateThreshold: config.duplicateThreshold,
		}
	}

	private config(): NormalizedMem0Config {
		return this.normalized
	}

	private mem0(): Mem0Client {
		this.client ??= this.mem0ClientFactory(mem0MemoryConfig(this.config()))
		return this.client
	}

	private async withMem0<T>(callback: (client: Mem0Client) => Promise<T>): Promise<T> {
		const client = this.mem0()
		try {
			return await callback(client)
		} catch (err) {
			// Errors may leave Mem0's internal pg clients in a bad state.
			// Close and clear so the next call starts fresh. On success we
			// intentionally keep the client alive — this store is cached by
			// the factory and a single Mem0 client serves the process lifetime
			// (see `42dfce1` for the historical connection-leak that motivated
			// the previous close-per-call behavior; the leak was per-instance,
			// not per-call, and the factory-level cache now prevents it).
			await closeMem0Client(client).catch(() => undefined)
			if (this.client === client) this.client = undefined
			throw err
		}
	}

	async dispose(): Promise<void> {
		if (!this.client) return
		const client = this.client
		this.client = undefined
		await closeMem0Client(client).catch(() => undefined)
	}

	async pickRandomSeeds(limit: number, options?: { userId?: string }): Promise<MemoryRecord[]> {
		const client = this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(this.config())))
		const userId = options?.userId ?? this.config().userId
		const tableName = pgIdentifier(this.config().collectionName)
		try {
			await client.connect()
			const result = await client.query<PgRecordRow>(
				`
				SELECT id::text AS id, payload
				FROM ${tableName}
				WHERE payload->>'user_id' = $1
				ORDER BY random()
				LIMIT $2
			`,
				[userId, limit],
			)
			return result.rows
				.filter((row): row is PgRecordRow & { id: string; payload: Record<string, unknown> } => {
					return (
						typeof row.id === "string" &&
						typeof row.payload === "object" &&
						row.payload !== null &&
						!Array.isArray(row.payload)
					)
				})
				.map(toPgvectorRecord)
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private filters(options: MemorySearchOptions = {}): Record<string, unknown> {
		const filters: Record<string, unknown> = { user_id: this.config().userId }
		for (const [key, raw] of Object.entries(options.filters ?? {})) {
			if (key === "tags" || key === "user_id") continue
			if (typeof raw !== "string") continue
			const value = raw.trim()
			if (value) filters[key] = value
		}
		return filters
	}
}

async function closeMem0Client(client: Mem0Client): Promise<void> {
	const raw = client as Mem0Client & Record<string, unknown>
	await Promise.all([closeVectorStore(raw.vectorStore), closeVectorStore(raw._entityStore)])
}

async function closeVectorStore(value: unknown): Promise<void> {
	if (!isRecord(value) || typeof value.close !== "function") return
	try {
		await (value.close as () => unknown)()
	} catch (error) {
		console.warn(`Failed to close Mem0 vector store: ${error instanceof Error ? error.message : String(error)}`)
	}
}

function toMemoryRecord(item: MemoryItem): MemoryRecord {
	const metadata = publicMemoryMetadata(item.metadata)
	return {
		id: item.id,
		content: item.memory ?? "",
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

function publicMemoryMetadata(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) return {}
	const metadata: Record<string, unknown> = {}
	for (const [key, child] of Object.entries(value)) {
		if (!MEM0_INTERNAL_METADATA_KEYS.has(key)) metadata[key] = child
	}
	return metadata
}

async function updateMem0Memory(
	client: Mem0Client,
	id: string,
	content: string,
	metadata: Record<string, unknown>,
): Promise<void> {
	const internal = client as Mem0Client & {
		updateMemory?: (
			memoryId: string,
			data: string,
			existingEmbeddings: Record<string, number[]>,
			metadata?: Record<string, unknown>,
		) => Promise<unknown>
	}
	if (typeof internal.updateMemory === "function") {
		await internal.updateMemory(id, content, {}, metadata)
		return
	}
	await client.update(id, content)
}

function recordMetadata(record: MemoryRecord): Record<string, unknown> {
	return isRecord(record.metadata) ? record.metadata : {}
}

function updatedRecordMetadata(record: MemoryRecord, input: MemoryStoreUpdateInput): Record<string, unknown> {
	const metadata = input.replaceMetadata
		? { ...(input.metadata ?? {}) }
		: { ...recordMetadata(record), ...(input.metadata ?? {}) }
	if (input.tags !== undefined) metadata.tags = input.tags
	return (
		normalizeMemoryStoreMetadata({
			content: input.content ?? record.content,
			tags: input.tags,
			metadata,
		}) ?? {}
	)
}

function toMemorySearchMatch(item: MemoryItem, similarityEligible: boolean): MemorySearchMatch {
	const score = clampOptionalScore(item.score)
	return {
		...toMemoryRecord(item),
		relevance: score,
		similarity: similarityEligible ? score : null,
	}
}

function memoryUserId(item: MemoryItem): string {
	const raw = item as MemoryItem & Record<string, unknown>
	return typeof raw.user_id === "string" ? raw.user_id : ""
}

function clampOptionalScore(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null
	return clampNumber(value, 0, 1)
}

const MEM0_INTERNAL_METADATA_KEYS = new Set(["user_id", "agent_id", "run_id", "primary_sector", "sector"])

async function withTimeout<T>(label: string, timeoutMs: number | undefined, promise: Promise<T>): Promise<T> {
	const timeout = timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
	if (!Number.isFinite(timeout) || timeout <= 0) return promise
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeout}ms`)), timeout)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}
