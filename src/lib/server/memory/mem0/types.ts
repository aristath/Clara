import type { ClientConfig } from "pg"

export type Mem0MemoryItem = {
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

export type Mem0Memory = {
	add(messages: string, config: Record<string, unknown>): Promise<{ results?: Mem0MemoryItem[] }>
	search(query: string, config: Record<string, unknown>): Promise<{ results?: Mem0MemoryItem[] }>
	getAll(config: Record<string, unknown>): Promise<{ results?: Mem0MemoryItem[] }>
	get(id: string): Promise<Mem0MemoryItem | null>
	delete(id: string): Promise<unknown>
}

export type ClosableMem0Runtime = Mem0Memory & {
	vectorStore?: { close?: () => unknown }
	_entityStore?: { close?: () => unknown }
	db?: { close?: () => unknown }
}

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

export type EmbeddingResponse = {
	data?: Array<{ embedding?: unknown }>
}

export interface NormalizedMem0Config {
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
