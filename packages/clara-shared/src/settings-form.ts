import type { DeviceSettings, Settings } from "./types.ts"

export type MemoryContextSettings = Required<NonNullable<Settings["memoryContext"]>>
export type WorkingMemoryContextSettings = Required<NonNullable<Settings["workingMemoryContext"]>>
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

export interface WorkingMemoryContextForm {
	pastDays: number
	futureDays: number
}

const DEFAULT_MEMORY_CONTEXT: MemoryContextSettings = {
	enabled: true,
	limit: 5,
	minScore: 0.35,
	maxChars: 1600,
	timeoutMs: 1800,
}

const DEFAULT_WORKING_MEMORY_CONTEXT: WorkingMemoryContextSettings = {
	pastDays: 7,
	futureDays: 7,
}

const DEFAULT_MEM0 = {
	userId: "user-1",
	collectionName: "clara_memories",
	vectorStoreProvider: "pgvector",
	embeddingModel: "ibm-granite/granite-embedding-311m-multilingual-r2",
	embeddingDims: 768,
	disableHistory: true,
	infer: false,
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

export function workingMemoryContextFromSettings(settings: Settings): WorkingMemoryContextSettings {
	const source = settings.workingMemoryContext ?? {}
	return {
		pastDays: Math.max(0, finiteNumber(source.pastDays, DEFAULT_WORKING_MEMORY_CONTEXT.pastDays)),
		futureDays: Math.max(0, finiteNumber(source.futureDays, DEFAULT_WORKING_MEMORY_CONTEXT.futureDays)),
	}
}

export function workingMemoryContextFromForm(form: WorkingMemoryContextForm): WorkingMemoryContextSettings {
	return {
		pastDays: Math.max(0, finiteNumber(form.pastDays, DEFAULT_WORKING_MEMORY_CONTEXT.pastDays)),
		futureDays: Math.max(0, finiteNumber(form.futureDays, DEFAULT_WORKING_MEMORY_CONTEXT.futureDays)),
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
			embeddingModel: mem0.embeddingModel ?? DEFAULT_MEM0.embeddingModel,
			embeddingBaseUrl: mem0.embeddingBaseUrl ?? "",
			embeddingApiKey: mem0.embeddingApiKey ?? "",
			embeddingDims: mem0.embeddingDims ?? DEFAULT_MEM0.embeddingDims,
			disableHistory: mem0.disableHistory ?? DEFAULT_MEM0.disableHistory,
			infer: mem0.infer ?? DEFAULT_MEM0.infer,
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
		vectorStoreConfigText: JSON.stringify(mem0.vectorStoreConfig ?? {}, null, 2),
		embeddingModel: mem0.embeddingModel ?? DEFAULT_MEM0.embeddingModel,
		embeddingBaseUrl: mem0.embeddingBaseUrl ?? "",
		embeddingApiKey: mem0.embeddingApiKey ?? "",
		embeddingDimsText: String(mem0.embeddingDims ?? DEFAULT_MEM0.embeddingDims),
		duplicateThreshold: mem0.duplicateThreshold ?? DEFAULT_MEM0.duplicateThreshold,
	}
}

export function memoryStoreFromForm(form: MemoryStoreForm, strict = false): MemoryStoreSettings {
	const embeddingDims = Number(form.embeddingDimsText)
	return {
		mem0: {
			userId: form.userId.trim() || DEFAULT_MEM0.userId,
			collectionName: form.collectionName.trim() || DEFAULT_MEM0.collectionName,
			vectorStoreProvider: DEFAULT_MEM0.vectorStoreProvider,
			vectorStoreConfig: parseJsonObject(form.vectorStoreConfigText, strict, "Mem0 vector store config must be a JSON object"),
			embeddingModel: form.embeddingModel.trim() || DEFAULT_MEM0.embeddingModel,
			embeddingBaseUrl: form.embeddingBaseUrl.trim() || undefined,
			embeddingApiKey: form.embeddingApiKey || undefined,
			embeddingDims: Number.isFinite(embeddingDims) && embeddingDims > 0 ? Math.floor(embeddingDims) : undefined,
			disableHistory: DEFAULT_MEM0.disableHistory,
			infer: DEFAULT_MEM0.infer,
			duplicateThreshold: Math.max(0, Math.min(1, finiteNumber(form.duplicateThreshold, DEFAULT_MEM0.duplicateThreshold))),
		},
	}
}

export function deviceSettingsFromSettings(
	settings: Settings,
	overrides: { defaultModel?: string } = {},
): DeviceSettings {
	const deviceSettings: DeviceSettings = {
		llmBaseUrl: settings.llmBaseUrl,
		llmApiKey: settings.llmApiKey,
		defaultModel: overrides.defaultModel ?? settings.defaultModel,
		mcpServers: settings.mcpServers,
	}

	if (settings.urlSummarizerBaseUrl !== undefined) {
		deviceSettings.urlSummarizerBaseUrl = settings.urlSummarizerBaseUrl
	}
	if (settings.activityHeartbeatMs !== undefined) {
		deviceSettings.activityHeartbeatMs = settings.activityHeartbeatMs
	}
	if (settings.toolPermissions !== undefined) {
		deviceSettings.toolPermissions = settings.toolPermissions
	}
	if (settings.toolIntentGuard !== undefined) {
		deviceSettings.toolIntentGuard = settings.toolIntentGuard
	}
	if (settings.autonomy !== undefined) {
		deviceSettings.autonomy = settings.autonomy
	}
	if (settings.postRunHook !== undefined) {
		deviceSettings.postRunHook = settings.postRunHook
	}
	if (settings.workingMemoryContext !== undefined) {
		deviceSettings.workingMemoryContext = settings.workingMemoryContext
	}
	if (settings.memoryStore !== undefined) {
		deviceSettings.memoryStore = settings.memoryStore
	}

	return deviceSettings
}

function finiteNumber(value: unknown, fallback: number): number {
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
