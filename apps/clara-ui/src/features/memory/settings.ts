import { memoryContextFromSettings, type Settings } from "@clara/shared"
export function memorySettingsDraft(settings: Settings) {
	return {
		memoryContextEnabled: memoryContextFromSettings(settings).enabled,
		songyaBaseUrl: settings.songyaBaseUrl ?? "http://127.0.0.1:8664",
	}
}
export type MemorySettingsDraft = ReturnType<typeof memorySettingsDraft>
