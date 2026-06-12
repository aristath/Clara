import type { ClientConfig } from "pg"

export interface PgClientLike {
	connect(): Promise<void>
	query<T extends Record<string, unknown> = Record<string, unknown>>(
		text: string,
		values?: readonly unknown[],
	): Promise<{ rows: T[] }>
	end(): Promise<void>
}

export type PgClientFactory = (config: ClientConfig) => PgClientLike

// Each carries an index signature so it satisfies the `Record<string, unknown>` constraint
// on `client.query<T>(...)` — a DB row legitimately has arbitrary columns beyond the typed
// ones, which is also how pg's own QueryResultRow is shaped.
export interface PgSearchRow {
	[column: string]: unknown
	id?: string
	payload?: unknown
	similarity?: number | string | null
}

export interface PgRecordRow {
	[column: string]: unknown
	id?: string
	payload?: unknown
}

export interface PgStatsRow {
	[column: string]: unknown
	total?: number | string
	recent?: number | string
	avg_salience?: number | string | null
	min_salience?: number | string | null
	max_salience?: number | string | null
	avg_lambda?: number | string | null
	salience_count?: number | string
}

export interface NormalizedMem0Config {
	userId: string
	collectionName: string
	vectorStoreProvider: string
	vectorStoreConfig: Record<string, unknown>
	embedderProvider: string
	embeddingModel: string
	embeddingBaseUrl?: string
	embeddingApiKey?: string
	embeddingDims?: number
	llmProvider: string
	llmModel: string
	llmBaseUrl?: string
	llmApiKey?: string
	disableHistory: boolean
	infer: boolean
	duplicateThreshold: number
}
