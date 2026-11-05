import { memoryContextFromSettings, type Settings } from "@clara/shared"
export function memorySettingsDraft(settings: Settings) {
	const context = memoryContextFromSettings(settings)
	return {
		memoryContextEnabled: context.enabled !== false,
		memoryContextUserLimit: context.user.limit,
		memoryContextUserMinScore: context.user.minScore,
		memoryContextAssistantLimit: context.assistant.limit,
		memoryContextAssistantMinScore: context.assistant.minScore,
		memoryContextTimeoutMs: context.timeoutMs ?? 1800,
	}
}
export type MemorySettingsDraft = ReturnType<typeof memorySettingsDraft>
