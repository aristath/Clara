import {
	normalizePgvectorConfig,
	normalizedVectorStoreConfig,
	pgConnectionLabel,
} from "./pgvector/config"
import { PgvectorTableStore } from "./pgvector/pgvector-store"
import { createPgClient } from "./pgvector/runtime"
import { clampInt } from "./pgvector/utils"
import type {
	NormalizedPgvectorConfig,
	PgClientFactory,
} from "./pgvector/types"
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

export class PgvectorMemoryStore implements MemoryStore {
	readonly backend = "pgvector"
	private readonly normalized: NormalizedPgvectorConfig
	private readonly pgvector: PgvectorTableStore

	constructor(
		settings: Settings,
		pgClientFactory: PgClientFactory = createPgClient,
	) {
		this.normalized = normalizePgvectorConfig(settings)
		this.pgvector = new PgvectorTableStore(this.normalized, pgClientFactory, this.backend)
	}

	async stats(): Promise<MemoryStats> {
		return this.pgvector.stats()
	}

	async list(options: MemoryListOptions): Promise<MemoryListResult> {
		const limit = clampInt(options.limit, 1, 100, 25)
		const offset = clampInt(options.offset, 0, Number.MAX_SAFE_INTEGER, 0)
		if (!options.query?.trim()) return this.pgvector.list({ limit, offset, sector: options.sector })
		const matches = await this.search(options.query, { limit: limit + offset, sector: options.sector })
		return { items: matches.slice(offset, offset + limit), total: matches.length, source: this.backend }
	}

	async search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		return this.query(query, options, false)
	}

	async searchSimilar(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchMatch[]> {
		return this.query(query, options, true)
	}

	async store(input: MemoryStoreInput): Promise<MemoryStoreResult> {
		const content = input.content.trim()
		if (!content) throw new Error("pgvector content is required")
		const metadata = normalizeMemoryStoreMetadata(input) ?? {}
		return this.pgvector.store(content, metadata, this.config().userId)
	}

	async get(id: string): Promise<MemoryRecord | null> {
		return this.pgvector.get(id)
	}

	async reinforce(id: string, boost?: number): Promise<void> {
		return this.pgvector.reinforce(id, boost)
	}

	async delete(id: string): Promise<void> {
		await this.pgvector.delete(id)
	}

	async projection(): Promise<MemoryProjection> {
		return this.pgvector.projection()
	}

	diagnostics(): MemoryStoreDiagnostics {
		const config = this.config()
		return {
			backend: this.backend,
			baseUrl: pgConnectionLabel(normalizedVectorStoreConfig(config)),
			duplicateThreshold: config.duplicateThreshold,
		}
	}

	private async query(query: string, options: MemorySearchOptions, forDedup: boolean): Promise<MemorySearchMatch[]> {
		const text = query.trim()
		if (!text) return []
		return this.pgvector.search(text, options, forDedup)
	}

	private config(): NormalizedPgvectorConfig {
		return this.normalized
	}
}
