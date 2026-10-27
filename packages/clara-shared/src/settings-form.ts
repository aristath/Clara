import type { DeviceSettings, Settings } from "./types.ts"

export interface MemoryContextSettings {
	enabled: boolean
	user: { limit: number; minScore: number }
	assistant: { limit: number; minScore: number }
	timeoutMs: number
}
export type MemoryContextForm = MemoryContextSettings
export type MemoryStoreSettings = NonNullable<Settings["memoryStore"]>

export interface MemoryStoreForm {
	backend?: "mem0" | "markdown"
	userId: string
	collectionName: string
	vectorStoreConfigText: string
	embeddingModel: string
	embeddingBaseUrl: string
	embeddingApiKey: string
	embeddingDimsText: string
	duplicateThreshold: number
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

/** Legacy leading-recall limits are ignored; role-specific recall has its own defaults. */
export function memoryContextFromSettings(settings: Pick<Settings, "memoryContext">): MemoryContextSettings {
	const source = settings.memoryContext ?? {}
	const clamp = (value: number | undefined, fallback: number, min: number, max: number) =>
		Number.isFinite(value) ? Math.max(min, Math.min(max, value!)) : fallback
	const side = (value: typeof source.user, limit: number, minScore: number) => ({
		limit: Math.floor(clamp(value?.limit, limit, 0, 100)),
		minScore: clamp(value?.minScore, minScore, -1, 1),
	})
	return {
		enabled: source.enabled !== false,
		user: side(source.user, 3, 0.5),
		assistant: side(source.assistant, 1, 0.8),
		timeoutMs: Math.floor(clamp(source.timeoutMs, 1800, 100, 10000)),
	}
}

export function memoryContextFromForm(form: MemoryContextForm): MemoryContextSettings {
	return memoryContextFromSettings({ memoryContext: form })
}

export function memoryStoreFromSettings(settings: Settings): MemoryStoreSettings {
	const mem0 = settings.memoryStore?.mem0 ?? {}
	return {
		...settings.memoryStore,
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
		...(memoryStore.backend === undefined ? {} : { backend: memoryStore.backend }),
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
		...(form.backend === undefined ? {} : { backend: form.backend }),
		mem0: {
			userId: form.userId.trim() || DEFAULT_MEM0.userId,
			collectionName: form.collectionName.trim() || DEFAULT_MEM0.collectionName,
			vectorStoreProvider: DEFAULT_MEM0.vectorStoreProvider,
			vectorStoreConfig: parseJsonObject(
				form.vectorStoreConfigText,
				strict,
				"Mem0 vector store config must be a JSON object",
			),
			embeddingModel: form.embeddingModel.trim() || DEFAULT_MEM0.embeddingModel,
			embeddingBaseUrl: form.embeddingBaseUrl.trim() || undefined,
			embeddingApiKey: form.embeddingApiKey || undefined,
			embeddingDims: Number.isFinite(embeddingDims) && embeddingDims > 0 ? Math.floor(embeddingDims) : undefined,
			disableHistory: DEFAULT_MEM0.disableHistory,
			infer: DEFAULT_MEM0.infer,
			duplicateThreshold: Math.max(
				0,
				Math.min(1, finiteNumber(form.duplicateThreshold, DEFAULT_MEM0.duplicateThreshold)),
			),
		},
	}
}

export function deviceSettingsFromSettings(
	settings: Settings,
	overrides: { defaultModel?: string } = {},
): DeviceSettings {
	const deviceSettings: DeviceSettings = {
		...(settings.wakeWord ? { wakeWord: settings.wakeWord } : {}),
		...(settings.audioInputDevice !== undefined ? { audioInputDevice: settings.audioInputDevice } : {}),
		...(settings.audioOutputDevice !== undefined ? { audioOutputDevice: settings.audioOutputDevice } : {}),
		...(settings.audioAutoPlay !== undefined ? { audioAutoPlay: settings.audioAutoPlay } : {}),
		...(settings.speechVolume !== undefined ? { speechVolume: settings.speechVolume } : {}),
		...(settings.breathingVolume !== undefined ? { breathingVolume: settings.breathingVolume } : {}),
		contextSize: settings.contextSize,
		...(settings.memoryContext !== undefined ? { memoryContext: settings.memoryContext } : {}),
		...(settings.innerVoiceModel !== undefined ? { innerVoiceModel: settings.innerVoiceModel } : {}),
		llmBaseUrl: settings.llmBaseUrl,
		llmApiKey: settings.llmApiKey,
		defaultModel: overrides.defaultModel ?? settings.defaultModel,
		...(settings.reasoningLevels !== undefined ? { reasoningLevels: settings.reasoningLevels } : {}),
		...(settings.defaultReasoningEffort !== undefined
			? { defaultReasoningEffort: settings.defaultReasoningEffort }
			: {}),
		mcpServers: settings.mcpServers,
	}

	if (settings.urlSummarizerBaseUrl !== undefined) {
		deviceSettings.urlSummarizerBaseUrl = settings.urlSummarizerBaseUrl
	}
	if (settings.browserSearchBaseUrl !== undefined) {
		deviceSettings.browserSearchBaseUrl = settings.browserSearchBaseUrl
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
	if (settings.memoryStore !== undefined) {
		deviceSettings.memoryStore = settings.memoryStore
	}
	if (settings.chatCompaction !== undefined) deviceSettings.chatCompaction = settings.chatCompaction
	if (settings.presenceContextMessages !== undefined)
		deviceSettings.presenceContextMessages = settings.presenceContextMessages

	return deviceSettings
}

function finiteNumber(value: unknown, fallback: number): number {
	return Number.isFinite(Number(value)) ? Number(value) : fallback
}

function parseJsonObject(value: string, strict: boolean, strictMessage: string): Record<string, unknown> {
	if (!value.trim()) return {}
	try {
		const parsed: unknown = JSON.parse(value)
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
		if (strict) throw new Error(strictMessage)
	} catch (err) {
		if (strict) throw err instanceof Error ? err : new Error(String(err))
	}
	return {}
}
