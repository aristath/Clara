import type { DeviceSettings, Settings } from "./types.ts"

export interface MemoryContextSettings {
	enabled: boolean
}
export type MemoryContextForm = MemoryContextSettings
export function memoryContextFromSettings(settings: Pick<Settings, "memoryContext">): MemoryContextSettings {
	return { enabled: settings.memoryContext?.enabled !== false }
}

export function memoryContextFromForm(form: MemoryContextForm): MemoryContextSettings {
	return memoryContextFromSettings({ memoryContext: form })
}

export function deviceSettingsFromSettings(
	settings: Settings,
	overrides: { defaultModel?: string } = {},
): DeviceSettings {
	const deviceSettings: DeviceSettings = {
		...(settings.wakeWord ? { wakeWord: settings.wakeWord } : {}),
		...(settings.audioInputDevices !== undefined ? { audioInputDevices: settings.audioInputDevices } : {}),
		...(settings.audioOutputDevices !== undefined ? { audioOutputDevices: settings.audioOutputDevices } : {}),
		...(settings.audioAutoPlay !== undefined ? { audioAutoPlay: settings.audioAutoPlay } : {}),
		...(settings.speechVolume !== undefined ? { speechVolume: settings.speechVolume } : {}),
		...(settings.breathingVolume !== undefined ? { breathingVolume: settings.breathingVolume } : {}),
		contextSize: settings.contextSize,
		recentHistoryPercent: settings.recentHistoryPercent,
		songyaBaseUrl: settings.songyaBaseUrl,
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
	if (settings.soulUpdate !== undefined) deviceSettings.soulUpdate = settings.soulUpdate
	if (settings.subconsciousEnabled !== undefined) deviceSettings.subconsciousEnabled = settings.subconsciousEnabled
	if (settings.chatCompaction !== undefined) deviceSettings.chatCompaction = settings.chatCompaction
	if (settings.presenceContextMessages !== undefined)
		deviceSettings.presenceContextMessages = settings.presenceContextMessages

	return deviceSettings
}
