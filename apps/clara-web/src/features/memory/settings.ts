import { memoryContextFromSettings, type Settings } from "@clara/shared"
export function memorySettingsDraft(settings: Settings) {
	const context = memoryContextFromSettings(settings)
	const config = settings.memoryStore ?? {}
	return {
		memoryRevisionPrompt: settings.memoryStore?.revisionPrompt,
		memoryReviewPrompt: settings.memoryStore?.reviewPrompt,
		memoryOrganizationPrompt: config.organizationPrompt,
		memoryOrganizationNeighbors: config.organizationNeighbors ?? 8,
		memoryScope: config.userId ?? "",
		memoryCollection: config.collectionName ?? "",
		embeddingModel: config.embeddingModel ?? "",
		embeddingBaseUrl: config.embeddingBaseUrl ?? "",
		embeddingApiKey: config.embeddingApiKey ?? "",
		embeddingDimensions: config.embeddingDims?.toString() ?? "",
		memoryContextEnabled: context.enabled !== false,
		memoryContextUserLimit: context.user.limit,
		memoryContextUserMinScore: context.user.minScore,
		memoryContextAssistantLimit: context.assistant.limit,
		memoryContextAssistantMinScore: context.assistant.minScore,
		memoryContextTimeoutMs: context.timeoutMs ?? 1800,
	}
}
export type MemorySettingsDraft = ReturnType<typeof memorySettingsDraft>

/** Save only edited Markdown settings, leaving inherited defaults absent. */
export function memoryStoreFromDraft(draft: MemorySettingsDraft, settings: Settings): Settings["memoryStore"] {
	const before = memorySettingsDraft(settings)
	const fields = {
		memoryScope: "userId",
		memoryCollection: "collectionName",
		embeddingModel: "embeddingModel",
		embeddingBaseUrl: "embeddingBaseUrl",
		embeddingApiKey: "embeddingApiKey",
	} as const
	const changed = (Object.keys(fields) as (keyof typeof fields)[]).filter((key) => draft[key] !== before[key])
	const dimensionsChanged = draft.embeddingDimensions !== before.embeddingDimensions
	const promptFields = {
		memoryRevisionPrompt: "revisionPrompt",
		memoryReviewPrompt: "reviewPrompt",
		memoryOrganizationPrompt: "organizationPrompt",
	} as const
	const promptsChanged = (Object.keys(promptFields) as (keyof typeof promptFields)[]).filter(
		(key) => draft[key] !== before[key],
	)
	const organizationChanged = draft.memoryOrganizationNeighbors !== before.memoryOrganizationNeighbors
	if (!changed.length && !dimensionsChanged && !promptsChanged.length && !organizationChanged)
		return settings.memoryStore
	const store = { ...settings.memoryStore }
	if (draft.memoryOrganizationNeighbors !== before.memoryOrganizationNeighbors)
		store.organizationNeighbors = draft.memoryOrganizationNeighbors
	for (const key of promptsChanged) {
		if (draft[key]?.trim()) store[promptFields[key]] = draft[key]
		else delete store[promptFields[key]]
	}
	if (changed.length || dimensionsChanged) {
		for (const key of changed) {
			const value = draft[key].trim()
			if (key === "memoryScope" && value && !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/.test(value))
				throw new Error(
					"Memory scope must be a canonical user ID: lowercase letters, numbers, underscores or internal hyphens",
				)
			if (key === "memoryCollection" && value && (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) || value === ".."))
				throw new Error("Invalid Markdown memory collection name")
			if (value) store[fields[key]] = value
			else delete store[fields[key]]
		}
		if (dimensionsChanged) {
			const value = draft.embeddingDimensions.trim()
			if (!value) delete store.embeddingDims
			else {
				const dimensions = Number(value)
				if (!Number.isSafeInteger(dimensions) || dimensions < 1)
					throw new Error("Embedding dimensions must be a positive integer")
				store.embeddingDims = dimensions
			}
		}
	}
	return store
}
