import { firstNonEmpty } from "@clara/shared"
import { normalizedVectorStoreConfig, pgClientConfig } from "./config"
import { embedText, embeddingConfigFromMemoryConfig } from "../../embeddings"
import type { NormalizedMem0Config, PgClientFactory, PgRecordRow, PgSearchRow, PgStatsRow } from "./types"
import {
	clampInt,
	clampNumber,
	isMissingPgvectorStore,
	numberField,
	pgIdentifier,
	pgJsonKey,
	pgVectorLiteral,
	stringField,
	toPgvectorRecord,
	toPgvectorSearchMatch,
} from "./utils"
import type {
	MemoryMetadataFilters,
	MemoryIdQueryOptions,
	MemoryIdQuerySort,
	MemoryIdQueryWhere,
	MemoryListResult,
	MemorySearchMatch,
	MemorySearchOptions,
	MemoryStats,
} from "../store"

export class Mem0PgvectorInspector {
	private readonly embeddingConfig: ReturnType<typeof embeddingConfigFromMemoryConfig>

	constructor(
		private readonly config: NormalizedMem0Config,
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
			const result = await client.query<PgStatsRow>(
				`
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
			`,
				[this.config.userId, cutoff],
			)
			const row = result.rows[0] ?? {}
			const salienceTotal = numberField(row.salience_count) ?? 0
			const avgSalience = numberField(row.avg_salience)
			const minSalience = numberField(row.min_salience)
			const maxSalience = numberField(row.max_salience)
			const avgLambda = numberField(row.avg_lambda)
			return {
				totalMemories: numberField(row.total) ?? 0,
				recentMemories: numberField(row.recent) ?? 0,
				avgSalience: avgSalience === null ? undefined : avgSalience.toFixed(3),
				decayStats:
					salienceTotal > 0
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

	async list(options: { limit: number; offset: number; filters?: MemoryMetadataFilters }): Promise<MemoryListResult> {
		const client = this.client()
		const params: unknown[] = [this.config.userId]
		const conditions = ["payload->>'user_id' = $1"]
		appendMetadataConditions(params, conditions, options)
		const where = `WHERE ${conditions.join(" AND ")}`
		params.push(options.limit, options.offset)
		try {
			await client.connect()
			const [listResult, countResult] = await Promise.all([
				client.query<PgRecordRow>(
					`
					SELECT id::text AS id, payload
					FROM ${this.table()}
					${where}
					ORDER BY COALESCE(payload->>'updatedAt', payload->>'createdAt', '') DESC, id::text ASC
					LIMIT $${params.length - 1} OFFSET $${params.length}
				`,
					params,
				),
				client.query<{ count?: number | string }>(
					`
					SELECT COUNT(*)::int AS count
					FROM ${this.table()}
					${where}
				`,
					params.slice(0, -2),
				),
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

	async queryIds(options: MemoryIdQueryOptions): Promise<string[]> {
		const client = this.client()
		const params: unknown[] = [this.config.userId]
		const conditions = ["payload->>'user_id' = $1"]
		appendIdQueryConditions(params, conditions, options)
		const orderBy = idQueryOrderBy(options.sort)
		const limit = optionalInteger(options.limit)
		const offset = optionalInteger(options.offset)
		let pagination = ""
		if (limit !== undefined) {
			params.push(Math.max(0, limit))
			pagination += `\n\t\t\t\tLIMIT $${params.length}`
		}
		if (offset !== undefined && offset > 0) {
			params.push(offset)
			pagination += `\n\t\t\t\tOFFSET $${params.length}`
		}
		try {
			await client.connect()
			const result = await client.query<{ id?: string }>(
				`
				SELECT id::text AS id
				FROM ${this.table()}
				WHERE ${conditions.join(" AND ")}
				ORDER BY ${orderBy}
				${pagination}
			`,
				params,
			)
			return result.rows.map((row) => stringField(row.id)).filter(Boolean)
		} catch (error) {
			if (isMissingPgvectorStore(error)) return []
			throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	async searchSimilar(query: string, options: MemorySearchOptions): Promise<MemorySearchMatch[]> {
		const limit = clampInt(options.limit, 1, 20, 5)
		const minSimilarity = options.minSimilarity ?? this.config.duplicateThreshold
		const embedding = await embedText(query, this.embeddingConfig, options.timeoutMs)
		const params: unknown[] = [pgVectorLiteral(embedding)]
		const conditions: string[] = []

		params.push(this.config.userId)
		conditions.push(`payload->>'user_id' = $${params.length}`)
		appendMetadataConditions(params, conditions, options)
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
				.map((row) => toPgvectorSearchMatch(row, true))
				.filter((match) => match.content.trim().length > 0)
		} catch (error) {
			if (isMissingPgvectorStore(error)) return []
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
			await client.query(
				`
				UPDATE ${this.table()}
				SET payload = jsonb_set(
					jsonb_set(
						jsonb_set(
							payload,
							'{salience}',
							to_jsonb(LEAST(1.0, GREATEST(0.0, COALESCE((payload->>'salience')::numeric, 0) + $3::numeric)))
						),
						'{last_seen_at}', to_jsonb($4::text)
					),
					'{updatedAt}', to_jsonb($4::text)
				)
				WHERE id = $1 AND payload->>'user_id' = $2
			`,
				[id, this.config.userId, normalizedBoost, now],
			)
		} catch (error) {
			if (!isMissingPgvectorStore(error)) throw error
		} finally {
			await client.end().catch(() => undefined)
		}
	}

	private client() {
		return this.pgClientFactory(pgClientConfig(normalizedVectorStoreConfig(this.config)))
	}

	private table(): string {
		return pgIdentifier(this.config.collectionName)
	}
}

function appendMetadataConditions(
	params: unknown[],
	conditions: string[],
	options: { filters?: MemoryMetadataFilters },
) {
	for (const [key, raw] of metadataFilterEntries(options.filters)) {
		const { includes, excludes } = parseFilterTerms(raw)
		const column = `payload->>${pgJsonKey(key)}`
		if (includes.length) {
			conditions.push(`${column} IN (${includes.map((value) => bindParam(params, value)).join(", ")})`)
		}
		if (excludes.length) {
			conditions.push(
				`(${column} IS NULL OR ${column} NOT IN (${excludes.map((value) => bindParam(params, value)).join(", ")}))`,
			)
		}
	}
	for (const tag of options.filters?.tags ?? []) {
		const value = tag.trim()
		if (!value) continue
		params.push(value)
		conditions.push(`payload->'tags' ? $${params.length}`)
	}
}

function bindParam(params: unknown[], value: string): string {
	params.push(value)
	return `$${params.length}`
}

/**
 * Parse a filter value into include/exclude term sets. Comma-separated; a leading "!" excludes.
 * e.g. "securities, archaeology" → include either; "!securities, !archaeology" → exclude both.
 */
function parseFilterTerms(raw: string): { includes: string[]; excludes: string[] } {
	const includes: string[] = []
	const excludes: string[] = []
	for (const part of raw.split(",")) {
		const term = part.trim()
		if (!term) continue
		if (term.startsWith("!")) {
			const value = term.slice(1).trim()
			if (value) excludes.push(value)
		} else {
			includes.push(term)
		}
	}
	return { includes, excludes }
}

function metadataFilterEntries(filters: MemoryMetadataFilters | undefined): [string, string][] {
	const entries: [string, string][] = []
	for (const [key, raw] of Object.entries(filters ?? {})) {
		if (key === "tags" || key === "user_id") continue
		if (typeof raw !== "string") continue
		const value = raw.trim()
		if (value) entries.push([key, value])
	}
	return entries
}

function appendIdQueryConditions(params: unknown[], conditions: string[], options: MemoryIdQueryOptions) {
	const text = options.text?.trim()
	if (text) {
		const pattern = `%${escapeLike(text)}%`
		const fields = normalizedFields(options.textFields, ["data", "textLemmatized"])
		const textConditions: string[] = []
		for (const field of fields) {
			params.push(pattern)
			textConditions.push(`${payloadTextExpression(field)} ILIKE $${params.length} ESCAPE '\\'`)
		}
		if (textConditions.length > 0) conditions.push(`(${textConditions.join(" OR ")})`)
	}

	for (const tag of normalizedStrings(options.tagsAll)) {
		params.push(tag)
		conditions.push(`COALESCE(payload->'tags' ? $${params.length}, false)`)
	}

	const tagsAny = normalizedStrings(options.tagsAny)
	if (tagsAny.length > 0) {
		params.push(tagsAny)
		conditions.push(`COALESCE(payload->'tags' ?| $${params.length}::text[], false)`)
	}

	const tagsNone = normalizedStrings(options.tagsNone)
	if (tagsNone.length > 0) {
		params.push(tagsNone)
		conditions.push(`NOT COALESCE(payload->'tags' ?| $${params.length}::text[], false)`)
	}

	for (const filter of options.where ?? []) {
		appendWhereCondition(params, conditions, filter)
	}

	const dateField = options.dateField?.trim()
	if (options.dateFrom?.trim()) {
		params.push(options.dateFrom.trim())
		conditions.push(`${payloadTextExpression(firstNonEmpty(dateField) ?? "as_of")} >= $${params.length}`)
	}
	if (options.dateTo?.trim()) {
		params.push(options.dateTo.trim())
		conditions.push(`${payloadTextExpression(firstNonEmpty(dateField) ?? "as_of")} <= $${params.length}`)
	}
}

function appendWhereCondition(params: unknown[], conditions: string[], filter: MemoryIdQueryWhere) {
	const field = filter.field?.trim()
	if (!field) throw new Error("Memory ID query filter field is required")
	const expression = payloadTextExpression(field)
	switch (filter.op) {
		case "eq":
			params.push(scalarQueryValue(filter))
			conditions.push(`${expression} = $${params.length}`)
			break
		case "ne":
			params.push(scalarQueryValue(filter))
			conditions.push(`${expression} IS DISTINCT FROM $${params.length}`)
			break
		case "contains":
			params.push(`%${escapeLike(scalarQueryValue(filter))}%`)
			conditions.push(`${expression} ILIKE $${params.length} ESCAPE '\\'`)
			break
		case "starts_with":
			params.push(`${escapeLike(scalarQueryValue(filter))}%`)
			conditions.push(`${expression} ILIKE $${params.length} ESCAPE '\\'`)
			break
		case "ends_with":
			params.push(`%${escapeLike(scalarQueryValue(filter))}`)
			conditions.push(`${expression} ILIKE $${params.length} ESCAPE '\\'`)
			break
		case "gt":
			params.push(scalarQueryValue(filter))
			conditions.push(`${expression} > $${params.length}`)
			break
		case "gte":
			params.push(scalarQueryValue(filter))
			conditions.push(`${expression} >= $${params.length}`)
			break
		case "lt":
			params.push(scalarQueryValue(filter))
			conditions.push(`${expression} < $${params.length}`)
			break
		case "lte":
			params.push(scalarQueryValue(filter))
			conditions.push(`${expression} <= $${params.length}`)
			break
		case "exists":
			conditions.push(`payload ? ${pgJsonKey(normalizedPayloadField(field))}`)
			break
		case "not_exists":
			conditions.push(`NOT (payload ? ${pgJsonKey(normalizedPayloadField(field))})`)
			break
		case "in": {
			const values = listQueryValues(filter)
			params.push(values)
			conditions.push(`${expression} = ANY($${params.length}::text[])`)
			break
		}
		case "not_in": {
			const values = listQueryValues(filter)
			params.push(values)
			conditions.push(`NOT (${expression} = ANY($${params.length}::text[]))`)
			break
		}
		default:
			throw new Error(`Unsupported memory ID query operator: ${String(filter.op)}`)
	}
}

function idQueryOrderBy(sort: MemoryIdQuerySort[] | undefined): string {
	const parts = (sort ?? [])
		.map((entry) => {
			const field = entry.field?.trim()
			if (!field) return null
			const direction = entry.direction === "asc" ? "ASC" : "DESC"
			return `${sortExpression(field)} ${direction}`
		})
		.filter((value): value is string => Boolean(value))
	if (!parts.length) parts.push("COALESCE(payload->>'updatedAt', payload->>'createdAt', '') DESC")
	parts.push("id::text ASC")
	return parts.join(", ")
}

function sortExpression(field: string): string {
	if (field.trim() === "id") return "id::text"
	return `COALESCE(${payloadTextExpression(field)}, '')`
}

function payloadTextExpression(field: string): string {
	return `payload->>${pgJsonKey(normalizedPayloadField(field))}`
}

function normalizedFields(input: string[] | undefined, fallback: string[]): string[] {
	const fields = normalizedStrings(input)
	return fields.length ? fields : fallback
}

function normalizedStrings(input: string[] | undefined): string[] {
	return [...new Set((input ?? []).map((value) => value.trim()).filter(Boolean))]
}

function normalizedPayloadField(field: string): string {
	const normalized = field.trim()
	if (normalized === "content" || normalized === "memory") return "data"
	return normalized
}

function scalarQueryValue(filter: MemoryIdQueryWhere): string {
	if (filter.value === undefined || filter.value === null || Array.isArray(filter.value)) {
		throw new Error(`Memory ID query operator ${filter.op} requires a scalar value`)
	}
	return String(filter.value)
}

function listQueryValues(filter: MemoryIdQueryWhere): string[] {
	const raw = Array.isArray(filter.value)
		? filter.value
		: filter.value === undefined || filter.value === null
			? []
			: [filter.value]
	const values = raw.map((value) => String(value).trim()).filter(Boolean)
	if (!values.length) throw new Error(`Memory ID query operator ${filter.op} requires at least one value`)
	return [...new Set(values)]
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

function optionalInteger(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined
	return Math.trunc(value)
}
