import { createHash, randomUUID } from "node:crypto"
import { buildMemoryProjection } from "../projection"
import {
	normalizedVectorStoreConfig,
	pgConnectionLabel,
	pgClientConfig,
} from "./config"
import { embedText, embeddingConfigFromMemoryConfig } from "../../embeddings"
import type {
	NormalizedPgvectorConfig,
	PgClientFactory,
	PgProjectionRow,
	PgProjectionStampRow,
	PgRecordRow,
	PgSearchRow,
	PgSectorCountRow,
	PgStatsRow,
} from "./types"
import {
	clampInt,
	clampNumber,
	isMissingPgvectorStore,
	isRecord,
	lemmatizeForSearch,
	numberField,
	parsePgVector,
	pgIdentifier,
	pgJsonKey,
	pgVectorLiteral,
	publicPayloadMetadata,
	stringField,
	toMillis,
	toPgvectorRecord,
	toPgvectorSearchMatch,
} from "./utils"
import type {
	MemoryListResult,
	MemoryProjection,
	MemoryRecord,
	MemorySearchMatch,
	MemorySearchOptions,
	MemoryStats,
	MemoryStoreResult,
} from "../store"

const MAX_PROJECTION_ROWS = 2_000

let projectionCache: MemoryProjection | null = null

export class PgvectorTableStore {
	private readonly embeddingConfig: ReturnType<typeof embeddingConfigFromMemoryConfig>

	constructor(
		private readonly config: NormalizedPgvectorConfig,
		private readonly pgClientFactory: PgClientFactory,
		private readonly source: string,
	) {
		this.embeddingConfig = embeddingConfigFromMemoryConfig(config)
	}

	async stats(): Promise<MemoryStats> {
		const client = this.client()
		try {
			await client.connect()
			const cutoff = new Date(Date.now() - 86_400_000).toISOString()
			const [result, sectors] = await Promise.all([
				client.query<PgStatsRow>(`
					SELECT
						COUNT(*)::int AS total,
						COUNT(*) FILTER (WHERE COALESCE(payload->>'createdAt', '') > $2)::int AS recent,
						COUNT(*) FILTER (WHERE payload->>'salience' ~ '^-?[0-9]+(\\.[0-9]+)?$')::int AS salience_count,
						AVG((payload->>'salience')::double precision) FILTER (WHERE payload->>'salience' ~ '^-?[0-9]+(\\.[0-9]+)?$') AS avg_salience,
						MIN((payload->>'salience')::double precision) FILTER (WHERE payload->>'salience' ~ '^-?[0-9]+(\\.[0-9]+)?$') AS min_salience,
						MAX((payload->>'salience')::double precision) FILTER (WHERE payload->>'salience' ~ '^-?[0-9]+(\\.[0-9]+)?$') AS max_salience,
						AVG((payload->>'decay_lambda')::double precision) FILTER (WHERE payload->>'decay_lambda' ~ '^-?[0-9]+(\\.[0-9]+)?$') AS avg_lambda
					FROM ${this.table()}
					WHERE payload->>'user_id' = $1
				`, [this.config.userId, cutoff]),
				client.query<PgSectorCountRow>(`
					SELECT
						COALESCE(NULLIF(payload->>'primary_sector', ''), NULLIF(payload->>'sector', ''), 'unknown') AS sector,
						COUNT(*)::int AS count
					FROM ${this.table()}
					WHERE payload->>'user_id' = $1
					GROUP BY sector
					ORDER BY count DESC, sector ASC
				`, [this.config.userId]),
			])
			const row = result.rows[0] ?? {}
			const salienceTotal = numberField(row.salience_count) ?? 0
			const avgSalience = numberField(row.avg_salience)
			const minSalience = numberField(row.min_salience)
			const maxSalience = numberField(row.max_salience)
			const avgLambda = numberField(row.avg_lambda)
			return {
				totalMemories: numberField(row.total) ?? 0,
				recentMemories: numberField(row.recent) ?? 0,
				sectorCounts: Object.fromEntries(sectors.rows.map((sector) => [
					stringField(sector.sector) || "unknown",
					numberField(sector.count) ?? 0,
				])),
				avgSalience: avgSalience === null ? undefined : avgSalience.toFixed(3),
				decayStats: salienceTotal > 0
					? {
						total: salienceTotal,
						avgLambda: (avgLambda ?? 0).toFixed(3),
						minSalience: (minSalience ?? 0).toFixed(3),
						maxSalience: (maxSalience ?? 0).toFixed(3),
					}
					: undefined,
				source: this.source,
			}
		} catch (error) {
			if (isMissingPgvectorStore(error)) return { totalMemories: 0, recentMemories: 0, source: this.source }
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async list(options: { limit: number; offset: number; sector?: string }): Promise<MemoryListResult> {
		const client = this.client()
		const params: unknown[] = [this.config.userId]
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
					FROM ${this.table()}
					${where}
					ORDER BY COALESCE(payload->>'updatedAt', payload->>'createdAt', '') DESC, id::text ASC
					LIMIT $${params.length - 1} OFFSET $${params.length}
				`, params),
				client.query<{ count?: number | string }>(`
					SELECT COUNT(*)::int AS count
					FROM ${this.table()}
					${where}
				`, params.slice(0, -2)),
			])
			return {
				items: listResult.rows.map(toPgvectorRecord).filter((record) => record.content.trim().length > 0),
				total: numberField(countResult.rows[0]?.count) ?? 0,
				source: this.source,
			}
		} catch (error) {
			if (isMissingPgvectorStore(error)) return { items: [], total: 0, source: this.source }
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async search(query: string, options: MemorySearchOptions, forDedup: boolean): Promise<MemorySearchMatch[]> {
		// Query pgvector directly so app-level relevance and dedup similarity stay normalized.
		const limit = clampInt(options.limit, 1, 20, 5)
		const minSimilarity = forDedup ? options.minSimilarity ?? this.config.duplicateThreshold : undefined
		const embedding = await embedText(query, this.embeddingConfig, options.timeoutMs)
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
			FROM ${this.table()}
			${where}
			ORDER BY vector <=> $1::vector ASC
			LIMIT $${params.length}
		`
		const client = this.client()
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

	async store(content: string, metadata: Record<string, unknown>, userId: string): Promise<MemoryStoreResult> {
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
		const embedding = await embedText(content, this.embeddingConfig)
		const client = this.client()
		try {
			await client.connect()
			await client.query(`
				INSERT INTO ${this.table()} (id, vector, payload)
				VALUES ($1, $2::vector, $3::jsonb)
			`, [id, pgVectorLiteral(embedding), payload])
			return { id, content, user_id: userId }
		} catch (error) {
			if (isMissingPgvectorStore(error)) throw new Error(`pgvector collection is not available: ${this.config.collectionName}`)
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async get(id: string): Promise<MemoryRecord | null> {
		const client = this.client()
		try {
			await client.connect()
			const result = await client.query<PgRecordRow>(`
				SELECT id::text AS id, payload
				FROM ${this.table()}
				WHERE id = $1 AND payload->>'user_id' = $2
			`, [id, this.config.userId])
			const row = result.rows[0]
			return row ? toPgvectorRecord(row) : null
		} catch (error) {
			if (isMissingPgvectorStore(error)) return null
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async reinforce(id: string, boost = 0.05): Promise<void> {
		const normalizedBoost = clampNumber(boost, 0, 1)
		const now = new Date().toISOString()
		const client = this.client()
		try {
			await client.connect()
			const result = await client.query<PgRecordRow>(`
				SELECT id::text AS id, payload
				FROM ${this.table()}
				WHERE id = $1 AND payload->>'user_id' = $2
			`, [id, this.config.userId])
			const row = result.rows[0]
			if (!row) return
			const payload = isRecord(row.payload) ? row.payload : {}
			const salience = clampNumber((numberField(payload.salience) ?? 0) + normalizedBoost, 0, 1)
			await client.query(`
				UPDATE ${this.table()}
				SET payload = $3::jsonb
				WHERE id = $1 AND payload->>'user_id' = $2
			`, [id, this.config.userId, {
				...payload,
				last_seen_at: now,
				salience,
				updatedAt: now,
			}])
		} catch (error) {
			if (!isMissingPgvectorStore(error)) throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async delete(id: string): Promise<void> {
		const client = this.client()
		try {
			await client.connect()
			await client.query(`
				DELETE FROM ${this.table()}
				WHERE id = $1 AND payload->>'user_id' = $2
			`, [id, this.config.userId])
		} catch (error) {
			if (!isMissingPgvectorStore(error)) throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async projection(): Promise<MemoryProjection> {
		const table = this.table()
		const userId = this.config.userId
		const client = this.client()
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
				this.source,
				pgConnectionLabel(normalizedVectorStoreConfig(this.config)),
				this.config.collectionName,
				userId,
				numberField(stamp?.count) ?? 0,
				stringField(stamp?.created),
				stringField(stamp?.updated),
				numberField(stamp?.min_dim) ?? 0,
				numberField(stamp?.max_dim) ?? 0,
				numberField(stamp?.vector_bytes) ?? 0,
				stringField(stamp?.max_id),
			].join(":")
			if (projectionCache?.cacheKey === cacheKey) return projectionCache

			const rows = (await client.query<PgProjectionRow>(`
				SELECT id::text AS id, payload, vector::text AS vector
				FROM ${table}
				WHERE vector IS NOT NULL AND payload->>'user_id' = $1
				ORDER BY COALESCE(payload->>'updatedAt', payload->>'createdAt', '') DESC, id::text ASC
				LIMIT $2
			`, [userId, MAX_PROJECTION_ROWS])).rows
			projectionCache = buildMemoryProjection(
				rows.flatMap((row) => {
					const vector = parsePgVector(row.vector)
					if (!vector) return []
					const payload = isRecord(row.payload) ? row.payload : {}
					const metadata = publicPayloadMetadata(payload)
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
				{ source: this.source, cacheKey },
			)
			return projectionCache
		} catch (error) {
			if (isMissingPgvectorStore(error)) {
				return buildMemoryProjection([], {
					source: this.source,
					cacheKey: `${this.source}:${this.config.collectionName}:${userId}:missing`,
				})
			}
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private client() {
		return this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(this.config)))
	}

	private filters(options: MemorySearchOptions = {}): Record<string, string> {
		const filters: Record<string, string> = { user_id: this.config.userId }
		if (options.sector?.trim()) filters.primary_sector = options.sector.trim()
		return filters
	}

	private table(): string {
		return pgIdentifier(this.config.collectionName)
	}
}
