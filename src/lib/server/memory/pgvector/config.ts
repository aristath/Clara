import { env } from "$env/dynamic/private"
import type { ClientConfig } from "pg"
import type { Settings } from "$lib/types/settings"
import type { NormalizedPgvectorConfig } from "./types"
import { DEFAULT_EMBEDDING_DIMS, DEFAULT_EMBEDDING_MODEL } from "../../embeddings"
import { clampNumber, intFromEnv, isRecord, numberField, stringField } from "./utils"

const DEFAULT_COLLECTION = "assistant_memories"
const DEFAULT_USER_ID = "assistant"
const DEFAULT_PG_HOST = "127.0.0.1"
const DEFAULT_PG_PORT = 5432
const DEFAULT_PG_DATABASE = "assistant_memories"
const DEFAULT_PG_USER = "assistant"

export function normalizePgvectorConfig(settings: Settings): NormalizedPgvectorConfig {
	const raw = settings.memoryStore?.pgvector ?? {}
	const vectorStoreConfig = isRecord(raw.vectorStoreConfig) ? raw.vectorStoreConfig : {}
	const embeddingDims = raw.embeddingDims ?? intFromEnv(env.PGVECTOR_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS
	return {
		userId: raw.userId?.trim() || env.PGVECTOR_USER_ID || DEFAULT_USER_ID,
		collectionName: raw.collectionName?.trim() || env.PGVECTOR_COLLECTION || DEFAULT_COLLECTION,
		vectorStoreConfig,
		embeddingModel: raw.embeddingModel?.trim() || env.PGVECTOR_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
		embeddingBaseUrl: raw.embeddingBaseUrl?.trim() || env.PGVECTOR_EMBEDDING_BASE_URL || undefined,
		embeddingApiKey: raw.embeddingApiKey ?? env.PGVECTOR_EMBEDDING_API_KEY ?? env.OPENAI_API_KEY,
		embeddingDims,
		duplicateThreshold: clampNumber(raw.duplicateThreshold ?? 0.96, 0, 1),
	}
}

export function normalizedVectorStoreConfig(config: NormalizedPgvectorConfig): Record<string, unknown> {
	const raw = config.vectorStoreConfig
	return {
		...raw,
		host: stringField(raw.host) || env.PGVECTOR_HOST || env.PGHOST || DEFAULT_PG_HOST,
		port: numberField(raw.port) ?? intFromEnv(env.PGVECTOR_PORT) ?? intFromEnv(env.PGPORT) ?? DEFAULT_PG_PORT,
		dbname: stringField(raw.dbname) || stringField(raw.database) || env.PGVECTOR_DATABASE || env.PGDATABASE || DEFAULT_PG_DATABASE,
		user: stringField(raw.user) || env.PGVECTOR_USER || env.PGUSER || DEFAULT_PG_USER,
		password: stringField(raw.password) || env.PGVECTOR_PASSWORD || env.PGPASSWORD || "",
		collectionName: config.collectionName,
		dimension: config.embeddingDims,
		embeddingModelDims: config.embeddingDims,
	}
}

export function pgConnectionLabel(config: Record<string, unknown>): string {
	const host = stringField(config.host) || DEFAULT_PG_HOST
	const port = numberField(config.port) ?? DEFAULT_PG_PORT
	const dbname = stringField(config.dbname) || DEFAULT_PG_DATABASE
	const user = stringField(config.user) || DEFAULT_PG_USER
	return `postgresql://${user}@${host}:${port}/${dbname}`
}

export function pgClientConfig(config: Record<string, unknown>): ClientConfig {
	return {
		database: stringField(config.dbname) || DEFAULT_PG_DATABASE,
		user: stringField(config.user) || DEFAULT_PG_USER,
		password: stringField(config.password),
		host: stringField(config.host) || DEFAULT_PG_HOST,
		port: numberField(config.port) ?? DEFAULT_PG_PORT,
	}
}
