import type { ClientConfig } from "pg"

export type PgClientLike = {
	connect(): Promise<void>
	query<T extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<{ rows: T[] }>
	end(): Promise<void>
}

export type PgClientFactory = (config: ClientConfig) => PgClientLike

export type PgSearchRow = {
	id?: string
	payload?: unknown
	similarity?: number | string | null
}

export type PgRecordRow = {
	id?: string
	payload?: unknown
}

export type PgStatsRow = {
	total?: number | string
	recent?: number | string
	avg_salience?: number | string | null
	min_salience?: number | string | null
	max_salience?: number | string | null
	avg_lambda?: number | string | null
	salience_count?: number | string
}

export type PgSectorCountRow = {
	sector?: string | null
	count?: number | string
}

export type PgProjectionStampRow = {
	count?: number | string
	created?: string | null
	updated?: string | null
	min_dim?: number | string | null
	max_dim?: number | string | null
	vector_bytes?: number | string | null
	max_id?: string | null
}

export type PgProjectionRow = {
	id?: string
	payload?: unknown
	vector?: string | null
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
