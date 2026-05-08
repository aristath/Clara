import type { Settings } from "$lib/types/settings"

export type MemoryContextSettings = Required<NonNullable<Settings["memoryContext"]>>
export type MemoryStoreSettings = NonNullable<Settings["memoryStore"]>

export interface MemoryContextForm {
	enabled: boolean
	limit: number
	minScore: number
	maxChars: number
	timeoutMs: number
}

export interface MemoryStoreForm {
	userId: string
	collectionName: string
	vectorStoreConfigText: string
	embeddingModel: string
	embeddingBaseUrl: string
	embeddingApiKey: string
	embeddingDimsText: string
	duplicateThreshold: number
}

const DEFAULT_MEMORY_CONTEXT: MemoryContextSettings = {
	enabled: true,
	limit: 5,
	minScore: 0.35,
	maxChars: 1600,
	timeoutMs: 1800,
}

const DEFAULT_PGVECTOR = {
	userId: "assistant",
	collectionName: "assistant_memories",
	embeddingModel: "ibm-granite/granite-embedding-311m-multilingual-r2",
	embeddingDims: 768,
	duplicateThreshold: 0.96,
}

export function memoryContextFromSettings(settings: Settings): MemoryContextSettings {
	const source = settings.memoryContext ?? {}
	return {
		enabled: source.enabled !== false,
		limit: source.limit ?? DEFAULT_MEMORY_CONTEXT.limit,
		minScore: source.minScore ?? DEFAULT_MEMORY_CONTEXT.minScore,
		maxChars: source.maxChars ?? DEFAULT_MEMORY_CONTEXT.maxChars,
		timeoutMs: source.timeoutMs ?? DEFAULT_MEMORY_CONTEXT.timeoutMs,
	}
}

export function memoryContextFromForm(form: MemoryContextForm): MemoryContextSettings {
	return {
		enabled: form.enabled,
		limit: Math.max(1, Math.floor(Number(form.limit) || DEFAULT_MEMORY_CONTEXT.limit)),
		minScore: Number(form.minScore) || 0,
		maxChars: Math.max(200, Math.floor(Number(form.maxChars) || DEFAULT_MEMORY_CONTEXT.maxChars)),
		timeoutMs: Math.max(100, Math.floor(Number(form.timeoutMs) || DEFAULT_MEMORY_CONTEXT.timeoutMs)),
	}
}

export function memoryStoreFromSettings(settings: Settings): MemoryStoreSettings {
	const pgvector = settings.memoryStore?.pgvector ?? {}
	return {
		pgvector: {
			userId: pgvector.userId ?? DEFAULT_PGVECTOR.userId,
			collectionName: pgvector.collectionName ?? DEFAULT_PGVECTOR.collectionName,
			vectorStoreConfig: pgvector.vectorStoreConfig ?? {},
			embeddingModel: pgvector.embeddingModel ?? DEFAULT_PGVECTOR.embeddingModel,
			embeddingBaseUrl: pgvector.embeddingBaseUrl ?? "",
			embeddingApiKey: pgvector.embeddingApiKey ?? "",
			embeddingDims: pgvector.embeddingDims ?? DEFAULT_PGVECTOR.embeddingDims,
			duplicateThreshold: pgvector.duplicateThreshold ?? DEFAULT_PGVECTOR.duplicateThreshold,
		},
	}
}

export function memoryStoreFormFromSettings(settings: Settings): MemoryStoreForm {
	const memoryStore = memoryStoreFromSettings(settings)
	const pgvector = memoryStore.pgvector ?? {}
	return {
		userId: pgvector.userId ?? DEFAULT_PGVECTOR.userId,
		collectionName: pgvector.collectionName ?? DEFAULT_PGVECTOR.collectionName,
		vectorStoreConfigText: JSON.stringify(pgvector.vectorStoreConfig ?? {}, null, 2),
		embeddingModel: pgvector.embeddingModel ?? DEFAULT_PGVECTOR.embeddingModel,
		embeddingBaseUrl: pgvector.embeddingBaseUrl ?? "",
		embeddingApiKey: pgvector.embeddingApiKey ?? "",
		embeddingDimsText: String(pgvector.embeddingDims ?? DEFAULT_PGVECTOR.embeddingDims),
		duplicateThreshold: pgvector.duplicateThreshold ?? DEFAULT_PGVECTOR.duplicateThreshold,
	}
}

export function memoryStoreFromForm(form: MemoryStoreForm, strict = false): MemoryStoreSettings {
	const embeddingDims = Number(form.embeddingDimsText)
	return {
		pgvector: {
			userId: form.userId.trim() || DEFAULT_PGVECTOR.userId,
			collectionName: form.collectionName.trim() || DEFAULT_PGVECTOR.collectionName,
			vectorStoreConfig: parseJsonObject(form.vectorStoreConfigText, strict, "pgvector vector store config must be a JSON object"),
			embeddingModel: form.embeddingModel.trim() || DEFAULT_PGVECTOR.embeddingModel,
			embeddingBaseUrl: form.embeddingBaseUrl.trim() || undefined,
			embeddingApiKey: form.embeddingApiKey || undefined,
			embeddingDims: Number.isFinite(embeddingDims) && embeddingDims > 0 ? Math.floor(embeddingDims) : undefined,
			duplicateThreshold: Math.max(0, Math.min(1, finiteNumber(form.duplicateThreshold, DEFAULT_PGVECTOR.duplicateThreshold))),
		},
	}
}

function finiteNumber(value: number, fallback: number): number {
	return Number.isFinite(Number(value)) ? Number(value) : fallback
}

function parseJsonObject(value: string, strict: boolean, strictMessage: string): Record<string, unknown> {
	if (!value.trim()) return {}
	try {
		const parsed = JSON.parse(value)
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
		if (strict) throw new Error(strictMessage)
	} catch (err) {
		if (strict) throw err instanceof Error ? err : new Error(String(err))
	}
	return {}
}
