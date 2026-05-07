import { withTimeout } from "../core/timeout"
import {
	mem0Config,
	normalizeMem0Config,
	normalizedVectorStoreConfig,
	pgConnectionLabel,
} from "./mem0/config"
import { DEFAULT_MEM0_OPERATION_TIMEOUT_MS } from "./mem0/embeddings"
import { PgvectorMem0Store } from "./mem0/pgvector-store"
import { closeMem0Memory, createMem0Memory, createPgClient } from "./mem0/runtime"
import type {
	Mem0Memory,
	Mem0MemoryItem,
	NormalizedMem0Config,
	PgClientFactory,
} from "./mem0/types"
import {
	clampInt,
	toMillis,
	toRecord,
	toSearchMatch,
} from "./mem0/utils"
import { normalizeMemoryStoreMetadata } from "./provenance"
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

export class Mem0MemoryStore implements MemoryStore {
	readonly backend = "mem0"
	private readonly normalized: NormalizedMem0Config
	private readonly pgvector: PgvectorMem0Store

	constructor(
		settings: Settings,
		private readonly memoryFactory: (config: Record<string, unknown>) => Mem0Memory = createMem0Memory,
		pgClientFactory: PgClientFactory = createPgClient,
	) {
		this.normalized = normalizeMem0Config(settings)
		this.pgvector = new PgvectorMem0Store(this.normalized, pgClientFactory, this.backend)
	}

	async stats(): Promise<MemoryStats> {
		if (this.config().vectorStoreProvider === "pgvector") return this.pgvector.stats()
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
			return this.pgvector.list({ limit, offset, sector: options.sector })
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
		const metadata = normalizeMemoryStoreMetadata(input) ?? {}
		const userId = input.userId?.trim() || this.config().userId
		if (this.config().vectorStoreProvider === "pgvector" && !this.config().infer) {
			return this.pgvector.store(content, metadata, userId)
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
		if (this.config().vectorStoreProvider === "pgvector") return this.pgvector.get(id)
		const memory = await this.withMem0Memory("Mem0 get", undefined, (client) => client.get(id))
		return memory ? toRecord(memory) : null
	}

	async reinforce(id: string, boost?: number): Promise<void> {
		if (this.config().vectorStoreProvider === "pgvector") return this.pgvector.reinforce(id, boost)
		// Mem0's public OSS JS API does not expose salience/reinforcement metadata.
	}

	async delete(id: string): Promise<void> {
		if (this.config().vectorStoreProvider === "pgvector") return this.pgvector.delete(id)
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
		return this.pgvector.projection()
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
		if (this.config().vectorStoreProvider === "pgvector") return this.pgvector.search(text, options, forDedup)
		const minSimilarity = forDedup ? options.minSimilarity ?? this.config().duplicateThreshold : undefined
		const result = await this.withMem0Memory("Mem0 search", options.timeoutMs, (memory) => memory.search(text, {
			topK: clampInt(options.limit, 1, 20, 5),
			threshold: minSimilarity,
			filters: this.filters(options),
		}))
		const items = Array.isArray(result.results) ? result.results : []
		return items.map((item) => toSearchMatch(item, forDedup))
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
