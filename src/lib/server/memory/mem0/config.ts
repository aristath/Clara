import { join } from "node:path"
import { env } from "$env/dynamic/private"
import type { ClientConfig } from "pg"
import type { Settings } from "$lib/types/settings"
import { expandPath, expandSettings, WORKSPACE_DIR } from "../../core/workspace"
import type { NormalizedMem0Config } from "./types"
import { clampNumber, compactUndefined, intFromEnv, isRecord, numberField, stringField } from "./utils"

const DEFAULT_COLLECTION = "assistant_memories"
const DEFAULT_USER_ID = "assistant"
const DEFAULT_EMBEDDING_MODEL = "ibm-granite/granite-embedding-311m-multilingual-r2"
const DEFAULT_EMBEDDING_DIMS = 768
const DEFAULT_VECTOR_STORE_PROVIDER = "pgvector"
const DEFAULT_PG_HOST = "127.0.0.1"
const DEFAULT_PG_PORT = 5432
const DEFAULT_PG_DATABASE = "assistant_memories"
const DEFAULT_PG_USER = "assistant"

export function normalizeMem0Config(settings: Settings): NormalizedMem0Config {
	const expanded = expandSettings(settings)
	const workspace = expanded.workspace || WORKSPACE_DIR
	const raw = expanded.memoryStore?.mem0 ?? {}
	const vectorStoreProvider = (raw.vectorStoreProvider?.trim() || env.MEM0_VECTOR_STORE || DEFAULT_VECTOR_STORE_PROVIDER).toLowerCase()
	const vectorStoreConfig = isRecord(raw.vectorStoreConfig) ? raw.vectorStoreConfig : {}
	const embeddingDims = raw.embeddingDims ?? intFromEnv(env.MEM0_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS
	const vectorDbPath = raw.vectorDbPath
		? expandPath(raw.vectorDbPath, workspace)
		: vectorStoreProvider === "memory"
			? expandPath(join(workspace, "mem0-vectors.db"), workspace)
			: undefined
	const historyDbPath = raw.historyDbPath
		? expandPath(raw.historyDbPath, workspace)
		: raw.disableHistory === false
			? expandPath(join(workspace, "mem0-history.db"), workspace)
			: undefined
	return {
		userId: raw.userId?.trim() || env.MEM0_USER_ID || DEFAULT_USER_ID,
		collectionName: raw.collectionName?.trim() || env.MEM0_COLLECTION || DEFAULT_COLLECTION,
		vectorStoreProvider,
		vectorStoreConfig,
		vectorDbPath,
		historyDbPath,
		disableHistory: raw.disableHistory !== false,
		infer: raw.infer === true,
		embeddingModel: raw.embeddingModel?.trim() || env.MEM0_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
		embeddingBaseUrl: raw.embeddingBaseUrl?.trim() || env.MEM0_EMBEDDING_BASE_URL || undefined,
		embeddingApiKey: raw.embeddingApiKey ?? env.MEM0_EMBEDDING_API_KEY ?? env.OPENAI_API_KEY,
		embeddingDims,
		llmModel: raw.llmModel?.trim() || settings.defaultModel || env.MEM0_LLM_MODEL || "gpt-5-mini",
		llmBaseUrl: raw.llmBaseUrl?.trim() || settings.llmBaseUrl || env.MEM0_LLM_BASE_URL || undefined,
		llmApiKey: raw.llmApiKey ?? settings.llmApiKey ?? env.MEM0_LLM_API_KEY ?? env.OPENAI_API_KEY,
		duplicateThreshold: clampNumber(raw.duplicateThreshold ?? 0.96, 0, 1),
	}
}

export function mem0Config(config: NormalizedMem0Config): Record<string, unknown> {
	const vectorStoreConfig = normalizedVectorStoreConfig(config)
	const historyStore = config.disableHistory
		? undefined
		: {
			provider: "sqlite",
			config: {
				historyDbPath: config.historyDbPath,
			},
		}
	return compactUndefined({
		embedder: {
			provider: "openai",
			config: {
				apiKey: config.embeddingApiKey,
				model: config.embeddingModel,
				baseURL: config.embeddingBaseUrl,
				embeddingDims: config.embeddingDims,
			},
		},
		vectorStore: {
			provider: config.vectorStoreProvider,
			config: vectorStoreConfig,
		},
		llm: {
			provider: "openai",
			config: {
				apiKey: config.llmApiKey,
				model: config.llmModel,
				baseURL: config.llmBaseUrl,
			},
		},
		disableHistory: config.disableHistory,
		historyStore,
		historyDbPath: config.historyDbPath,
	})
}

export function normalizedVectorStoreConfig(config: NormalizedMem0Config): Record<string, unknown> {
	if (config.vectorStoreProvider === "pgvector") {
		const raw = config.vectorStoreConfig
		return {
			...raw,
			host: stringField(raw.host) || env.MEM0_PGVECTOR_HOST || env.PGHOST || DEFAULT_PG_HOST,
			port: numberField(raw.port) ?? intFromEnv(env.MEM0_PGVECTOR_PORT) ?? intFromEnv(env.PGPORT) ?? DEFAULT_PG_PORT,
			dbname: stringField(raw.dbname) || stringField(raw.database) || env.MEM0_PGVECTOR_DATABASE || env.PGDATABASE || DEFAULT_PG_DATABASE,
			user: stringField(raw.user) || env.MEM0_PGVECTOR_USER || env.PGUSER || DEFAULT_PG_USER,
			password: stringField(raw.password) || env.MEM0_PGVECTOR_PASSWORD || env.PGPASSWORD || "",
			collectionName: config.collectionName,
			dimension: config.embeddingDims,
			embeddingModelDims: config.embeddingDims,
		}
	}
	return {
		...config.vectorStoreConfig,
		collectionName: config.collectionName,
		dbPath: config.vectorDbPath,
		dimension: config.embeddingDims,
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

export function embeddingBaseUrl(config: NormalizedMem0Config): string {
	return (config.embeddingBaseUrl?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "")
}
