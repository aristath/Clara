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
	vectorStoreProvider: string
	vectorStoreConfigText: string
	vectorDbPath: string
	historyDbPath: string
	historyEnabled: boolean
	infer: boolean
	embeddingModel: string
	embeddingBaseUrl: string
	embeddingApiKey: string
	embeddingDimsText: string
	llmModel: string
	llmBaseUrl: string
	llmApiKey: string
	duplicateThreshold: number
}

const DEFAULT_MEMORY_CONTEXT: MemoryContextSettings = {
	enabled: true,
	limit: 5,
	minScore: 0.35,
	maxChars: 1600,
	timeoutMs: 1800,
}

const DEFAULT_MEM0 = {
	userId: "assistant",
	collectionName: "assistant_memories",
	vectorStoreProvider: "pgvector",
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
	const mem0 = settings.memoryStore?.mem0 ?? {}
	return {
		mem0: {
			userId: mem0.userId ?? DEFAULT_MEM0.userId,
			collectionName: mem0.collectionName ?? DEFAULT_MEM0.collectionName,
			vectorStoreProvider: mem0.vectorStoreProvider ?? DEFAULT_MEM0.vectorStoreProvider,
			vectorStoreConfig: mem0.vectorStoreConfig ?? {},
			vectorDbPath: mem0.vectorDbPath ?? "",
			historyDbPath: mem0.historyDbPath ?? "",
			disableHistory: mem0.disableHistory !== false,
			infer: mem0.infer === true,
			embeddingModel: mem0.embeddingModel ?? DEFAULT_MEM0.embeddingModel,
			embeddingBaseUrl: mem0.embeddingBaseUrl ?? "",
			embeddingApiKey: mem0.embeddingApiKey ?? "",
			embeddingDims: mem0.embeddingDims ?? DEFAULT_MEM0.embeddingDims,
			llmModel: mem0.llmModel ?? "",
			llmBaseUrl: mem0.llmBaseUrl ?? "",
			llmApiKey: mem0.llmApiKey ?? "",
			duplicateThreshold: mem0.duplicateThreshold ?? DEFAULT_MEM0.duplicateThreshold,
		},
	}
}

export function memoryStoreFormFromSettings(settings: Settings): MemoryStoreForm {
	const memoryStore = memoryStoreFromSettings(settings)
	const mem0 = memoryStore.mem0 ?? {}
	return {
		userId: mem0.userId ?? DEFAULT_MEM0.userId,
		collectionName: mem0.collectionName ?? DEFAULT_MEM0.collectionName,
		vectorStoreProvider: mem0.vectorStoreProvider ?? DEFAULT_MEM0.vectorStoreProvider,
		vectorStoreConfigText: JSON.stringify(mem0.vectorStoreConfig ?? {}, null, 2),
		vectorDbPath: mem0.vectorDbPath ?? "",
		historyDbPath: mem0.historyDbPath ?? "",
		historyEnabled: mem0.disableHistory === false,
		infer: mem0.infer === true,
		embeddingModel: mem0.embeddingModel ?? DEFAULT_MEM0.embeddingModel,
		embeddingBaseUrl: mem0.embeddingBaseUrl ?? "",
		embeddingApiKey: mem0.embeddingApiKey ?? "",
		embeddingDimsText: String(mem0.embeddingDims ?? DEFAULT_MEM0.embeddingDims),
		llmModel: mem0.llmModel ?? "",
		llmBaseUrl: mem0.llmBaseUrl ?? "",
		llmApiKey: mem0.llmApiKey ?? "",
		duplicateThreshold: mem0.duplicateThreshold ?? DEFAULT_MEM0.duplicateThreshold,
	}
}

export function memoryStoreFromForm(form: MemoryStoreForm, strict = false): MemoryStoreSettings {
	const vectorStoreProvider = form.vectorStoreProvider.trim().toLowerCase() || DEFAULT_MEM0.vectorStoreProvider
	const embeddingDims = Number(form.embeddingDimsText)
	return {
		mem0: {
			userId: form.userId.trim() || DEFAULT_MEM0.userId,
			collectionName: form.collectionName.trim() || DEFAULT_MEM0.collectionName,
			vectorStoreProvider,
			vectorStoreConfig: parseJsonObject(form.vectorStoreConfigText, strict, "Mem0 vector store config must be a JSON object"),
			vectorDbPath: vectorStoreProvider === "memory" ? form.vectorDbPath.trim() || undefined : undefined,
			historyDbPath: form.historyEnabled ? form.historyDbPath.trim() || undefined : undefined,
			disableHistory: !form.historyEnabled,
			infer: form.infer,
			embeddingModel: form.embeddingModel.trim() || DEFAULT_MEM0.embeddingModel,
			embeddingBaseUrl: form.embeddingBaseUrl.trim() || undefined,
			embeddingApiKey: form.embeddingApiKey || undefined,
			embeddingDims: Number.isFinite(embeddingDims) && embeddingDims > 0 ? Math.floor(embeddingDims) : undefined,
			llmModel: form.llmModel.trim() || undefined,
			llmBaseUrl: form.llmBaseUrl.trim() || undefined,
			llmApiKey: form.llmApiKey || undefined,
			duplicateThreshold: Math.max(0, Math.min(1, finiteNumber(form.duplicateThreshold, DEFAULT_MEM0.duplicateThreshold))),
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
