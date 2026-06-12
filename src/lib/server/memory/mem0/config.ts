import type { ClientConfig } from "pg"
import type { Settings } from "$lib/types/settings"
import type { MemoryConfig } from "mem0ai/oss"
import { SHARED_MEMORY_USER_ID } from "../../core/paths"
import type { NormalizedMem0Config } from "./types"
import { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_DIMS, DEFAULT_EMBEDDING_MODEL } from "../../embeddings"
import { firstNonEmpty } from "@clara/shared"
import { clampNumber, compactUndefined, intFromEnv, isRecord, numberField, stringField } from "./utils"

const env = process.env

const DEFAULT_COLLECTION = "clara_memories"
const DEFAULT_VECTOR_STORE_PROVIDER = "pgvector"
const DEFAULT_EMBEDDER_PROVIDER = "openai"
const DEFAULT_LLM_PROVIDER = "openai"
const DEFAULT_PG_HOST = "127.0.0.1"
const DEFAULT_PG_PORT = 5432
const DEFAULT_PG_DATABASE = "clara_memories"
const DEFAULT_PG_USER = "clara"

export function normalizeMem0Config(settings: Settings): NormalizedMem0Config {
	const raw = settings.memoryStore?.mem0 ?? {}
	const vectorStoreConfig = isRecord(raw.vectorStoreConfig) ? raw.vectorStoreConfig : {}
	const embeddingDims = raw.embeddingDims ?? intFromEnv(env.MEM0_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS
	return {
		userId: firstNonEmpty(raw.userId, env.MEM0_USER_ID) ?? SHARED_MEMORY_USER_ID,
		collectionName: firstNonEmpty(raw.collectionName, env.MEM0_COLLECTION) ?? DEFAULT_COLLECTION,
		vectorStoreProvider:
			firstNonEmpty(raw.vectorStoreProvider, env.MEM0_VECTOR_STORE_PROVIDER) ?? DEFAULT_VECTOR_STORE_PROVIDER,
		vectorStoreConfig,
		embedderProvider: firstNonEmpty(raw.embedderProvider, env.MEM0_EMBEDDER_PROVIDER) ?? DEFAULT_EMBEDDER_PROVIDER,
		embeddingModel: firstNonEmpty(raw.embeddingModel, env.MEM0_EMBEDDING_MODEL) ?? DEFAULT_EMBEDDING_MODEL,
		embeddingBaseUrl:
			firstNonEmpty(raw.embeddingBaseUrl, env.MEM0_EMBEDDING_BASE_URL) ?? DEFAULT_EMBEDDING_BASE_URL,
		embeddingApiKey: firstNonEmpty(raw.embeddingApiKey, env.MEM0_EMBEDDING_API_KEY, env.OPENAI_API_KEY) ?? "local",
		embeddingDims,
		llmProvider: firstNonEmpty(raw.llmProvider, env.MEM0_LLM_PROVIDER) ?? DEFAULT_LLM_PROVIDER,
		llmModel: firstNonEmpty(raw.llmModel, env.MEM0_LLM_MODEL, settings.defaultModel) ?? "local",
		llmBaseUrl: firstNonEmpty(raw.llmBaseUrl, env.MEM0_LLM_BASE_URL, settings.llmBaseUrl),
		llmApiKey:
			firstNonEmpty(raw.llmApiKey, env.MEM0_LLM_API_KEY, settings.llmApiKey, env.OPENAI_API_KEY) ?? "local",
		disableHistory: raw.disableHistory ?? booleanFromEnv(env.MEM0_DISABLE_HISTORY) ?? true,
		infer: raw.infer ?? booleanFromEnv(env.MEM0_INFER) ?? false,
		duplicateThreshold: clampNumber(raw.duplicateThreshold ?? 0.96, 0, 1),
	}
}

export function mem0MemoryConfig(config: NormalizedMem0Config): Partial<MemoryConfig> {
	return compactUndefined({
		embedder: {
			provider: config.embedderProvider,
			config: {
				apiKey: config.embeddingApiKey,
				model: config.embeddingModel,
				baseURL: config.embeddingBaseUrl,
				embeddingDims: config.embeddingDims,
			},
		},
		vectorStore: {
			provider: config.vectorStoreProvider,
			config: normalizedVectorStoreConfig(config),
		},
		llm: {
			provider: config.llmProvider,
			config: {
				apiKey: config.llmApiKey,
				model: config.llmModel,
				baseURL: config.llmBaseUrl,
			},
		},
		disableHistory: config.disableHistory,
	})
}

export function normalizedVectorStoreConfig(config: NormalizedMem0Config): Record<string, unknown> {
	const raw = config.vectorStoreConfig
	return {
		...raw,
		host: firstNonEmpty(stringField(raw.host), env.MEM0_PGVECTOR_HOST) ?? DEFAULT_PG_HOST,
		port: numberField(raw.port) ?? intFromEnv(env.MEM0_PGVECTOR_PORT) ?? DEFAULT_PG_PORT,
		dbname:
			firstNonEmpty(stringField(raw.dbname), stringField(raw.database), env.MEM0_PGVECTOR_DATABASE) ??
			DEFAULT_PG_DATABASE,
		user: firstNonEmpty(stringField(raw.user), env.MEM0_PGVECTOR_USER) ?? DEFAULT_PG_USER,
		password: firstNonEmpty(stringField(raw.password), env.MEM0_PGVECTOR_PASSWORD) ?? "",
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

function booleanFromEnv(value: string | undefined): boolean | undefined {
	if (value === undefined || value.trim() === "") return undefined
	if (/^(1|true|yes|on)$/i.test(value.trim())) return true
	if (/^(0|false|no|off)$/i.test(value.trim())) return false
	return undefined
}
