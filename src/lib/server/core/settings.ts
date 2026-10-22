import { readFile, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { deepMerge } from "./overlay.ts"
import { userSettingsPath } from "./users.ts"
import { defaultWorkspace } from "./workspace.ts"
import { DeviceSettingsPublishedError, readDeviceSettingsRecord, writeDeviceSettingsRecord } from "./device-settings.ts"
import { currentUserId } from "./users.ts"
import { publishSyncAvailable } from "$lib/server/sync/change-signal"
import {
	DEFAULT_ACTIVITY_HEARTBEAT_MS,
	DEFAULT_REASONING_LEVELS,
	DEFAULT_PRESENCE_CONTEXT_MESSAGES,
	resolveChatCompaction,
	reasoningOptions,
	defaultToolIntentGuard,
	defaultToolPermissions,
	normalizeActivityHeartbeatMs,
	normalizeAutonomySettings,
	normalizeToolIntentGuard,
	normalizeToolPermissions,
} from "@clara/shared"
import {
	DEFAULT_BROWSER_SEARCH_BASE_URL,
	DEFAULT_URL_SUMMARIZER_BASE_URL,
	type DeviceSettings,
	type MCPServerConfig,
	type Settings,
	type UserPreferences,
} from "$lib/types/settings"

function deviceDefaults(): DeviceSettings {
	return {
		contextSize: 0,
		innerVoiceModel: "subconcious",
		wakeWord: { enabled: false, phrase: "Clara", sessionId: "", threshold: 0.1 },
		audioInputDevice: "",
		audioOutputDevice: "",
		audioAutoPlay: true,
		speechVolume: 1,
		breathingVolume: 0.25,
		llmBaseUrl: process.env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		llmApiKey: process.env.LLM_API_KEY ?? "local",
		defaultModel: "",
		presenceContextMessages: DEFAULT_PRESENCE_CONTEXT_MESSAGES,
		chatCompaction: resolveChatCompaction(),
		reasoningLevels: [...DEFAULT_REASONING_LEVELS],
		defaultReasoningEffort: "xhigh",
		urlSummarizerBaseUrl: DEFAULT_URL_SUMMARIZER_BASE_URL,
		browserSearchBaseUrl: DEFAULT_BROWSER_SEARCH_BASE_URL,
		activityHeartbeatMs: normalizeActivityHeartbeatMs(
			process.env.ACTIVITY_HEARTBEAT_MS ?? DEFAULT_ACTIVITY_HEARTBEAT_MS,
		),
		mcpServers: [],
		toolPermissions: defaultToolPermissions(),
		toolIntentGuard: defaultToolIntentGuard(),
		autonomy: normalizeAutonomySettings(undefined),
	}
}

function userPreferenceDefaults(): UserPreferences {
	return {
		workspace: defaultWorkspace(),
	}
}

export async function loadSettings(): Promise<Settings> {
	return {
		...loadDeviceSettings(),
		...(await loadUserPreferences()),
	}
}

export function loadDeviceSettings(): DeviceSettings {
	return deviceSettingsFrom(readDeviceSettingsRecord())
}

async function loadUserPreferences(): Promise<UserPreferences> {
	const userSettings = await loadJson(userSettingsPath())
	return userPreferencesFrom(userSettings)
}

export function saveDeviceSettings(settings: DeviceSettings): void {
	const existing = loadDeviceSettings()
	try {
		writeDeviceSettingsRecord(
			deviceSettingsFrom({
				...settings,
				// Older clients cannot unset the selected backend by omitting this new field.
				memoryStore:
					settings.memoryStore === undefined
						? existing.memoryStore
						: {
								...settings.memoryStore,
								...(settings.memoryStore.backend === undefined &&
								existing.memoryStore?.backend !== undefined
									? { backend: existing.memoryStore.backend }
									: {}),
							},
				reasoningLevels: settings.reasoningLevels ?? existing.reasoningLevels,
				defaultReasoningEffort: settings.defaultReasoningEffort ?? existing.defaultReasoningEffort,
				speechVolume: settings.speechVolume ?? existing.speechVolume,
				breathingVolume: settings.breathingVolume ?? existing.breathingVolume,
				innerVoiceModel: settings.innerVoiceModel ?? existing.innerVoiceModel,
				contextSize: settings.contextSize ?? existing.contextSize,
				memoryContext: settings.memoryContext ?? existing.memoryContext,
				chatCompaction: settings.chatCompaction ?? existing.chatCompaction,
				presenceContextMessages: settings.presenceContextMessages ?? existing.presenceContextMessages,
				toolIntentGuard: settings.toolIntentGuard ?? existing.toolIntentGuard,
			}),
		)
	} catch (error) {
		if (error instanceof DeviceSettingsPublishedError) publishSyncAvailable(null, "settings")
		throw error
	}
	publishSyncAvailable(null, "settings")
}

export async function saveUserPreferences(preferences: UserPreferences): Promise<void> {
	const path = userSettingsPath()
	const existing = await loadUserPreferences()
	mkdirSync(dirname(path), { recursive: true })
	await writeFile(
		path,
		JSON.stringify(
			userPreferencesFrom({
				...preferences,
				defaultBreathingPreset: preferences.defaultBreathingPreset ?? existing.defaultBreathingPreset,
			}),
			null,
			2,
		),
	)
	publishSyncAvailable(currentUserId(), "settings")
}

async function loadJson(path: string): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
	} catch (err) {
		if (isMissingPathError(err)) return {}
		throw err
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}

function pickDeviceSettings(input: Record<string, unknown> | Partial<Settings>): Partial<DeviceSettings> {
	const raw = input as Record<string, unknown>
	const postRunHook = pickPostRunHook(raw.postRunHook)
	const memoryStore = pickMemoryStore(raw.memoryStore)
	const autonomy = pickAutonomySettings(raw.autonomy)
	const soulUpdate = pickSoulUpdate(raw.soulUpdate)
	return {
		...(typeof raw.contextSize === "number" && Number.isSafeInteger(raw.contextSize) && raw.contextSize >= 0
			? { contextSize: raw.contextSize }
			: {}),
		...(isRecord(raw.memoryContext) ? { memoryContext: raw.memoryContext } : {}),
		...(typeof raw.innerVoiceModel === "string" && raw.innerVoiceModel.trim()
			? { innerVoiceModel: raw.innerVoiceModel.trim() }
			: {}),
		...(typeof raw.presenceContextMessages === "number" &&
		Number.isSafeInteger(raw.presenceContextMessages) &&
		raw.presenceContextMessages >= 0
			? { presenceContextMessages: raw.presenceContextMessages }
			: {}),
		...(isRecord(raw.chatCompaction) ? { chatCompaction: resolveChatCompaction(raw.chatCompaction) } : {}),
		...(isRecord(raw.wakeWord) ? { wakeWord: raw.wakeWord as NonNullable<DeviceSettings["wakeWord"]> } : {}),
		...(typeof raw.audioInputDevice === "string" ? { audioInputDevice: raw.audioInputDevice.trim() } : {}),
		...(typeof raw.audioOutputDevice === "string" ? { audioOutputDevice: raw.audioOutputDevice.trim() } : {}),
		...(typeof raw.audioAutoPlay === "boolean" ? { audioAutoPlay: raw.audioAutoPlay } : {}),
		...(typeof raw.speechVolume === "number" ? { speechVolume: raw.speechVolume } : {}),
		...(typeof raw.breathingVolume === "number" ? { breathingVolume: raw.breathingVolume } : {}),
		...(typeof raw.llmBaseUrl === "string" ? { llmBaseUrl: raw.llmBaseUrl } : {}),
		...(typeof raw.llmApiKey === "string" ? { llmApiKey: raw.llmApiKey } : {}),
		...(typeof raw.defaultModel === "string" ? { defaultModel: raw.defaultModel } : {}),
		...(Array.isArray(raw.reasoningLevels)
			? {
					reasoningLevels: raw.reasoningLevels
						.filter((level): level is string => typeof level === "string" && !!level.trim())
						.map((level) => level.trim()),
				}
			: {}),
		...(typeof raw.defaultReasoningEffort === "string"
			? { defaultReasoningEffort: raw.defaultReasoningEffort.trim() }
			: {}),
		...(typeof raw.urlSummarizerBaseUrl === "string"
			? { urlSummarizerBaseUrl: raw.urlSummarizerBaseUrl.trim() || DEFAULT_URL_SUMMARIZER_BASE_URL }
			: {}),
		...(typeof raw.browserSearchBaseUrl === "string"
			? { browserSearchBaseUrl: raw.browserSearchBaseUrl.trim() || DEFAULT_BROWSER_SEARCH_BASE_URL }
			: {}),
		...(raw.activityHeartbeatMs !== undefined
			? { activityHeartbeatMs: normalizeActivityHeartbeatMs(raw.activityHeartbeatMs) }
			: {}),
		...(Array.isArray(raw.mcpServers) ? { mcpServers: raw.mcpServers as MCPServerConfig[] } : {}),
		...(raw.toolPermissions !== undefined
			? { toolPermissions: normalizeToolPermissions(raw.toolPermissions) }
			: {}),
		...(raw.toolIntentGuard !== undefined
			? { toolIntentGuard: normalizeToolIntentGuard(raw.toolIntentGuard) }
			: {}),
		...(autonomy ? { autonomy } : {}),
		...(soulUpdate ? { soulUpdate } : {}),
		...(postRunHook ? { postRunHook } : {}),
		...(memoryStore ? { memoryStore } : {}),
	}
}

function pickAutonomySettings(value: unknown): DeviceSettings["autonomy"] | undefined {
	if (!isRecord(value)) return undefined
	return normalizeAutonomySettings(value)
}

function pickSoulUpdate(value: unknown): DeviceSettings["soulUpdate"] | undefined {
	if (!isRecord(value)) return undefined
	return { enabled: value.enabled !== false }
}

function pickMemoryStore(value: unknown): DeviceSettings["memoryStore"] | undefined {
	if (!isRecord(value)) return undefined
	const backend = value.backend
	if (backend !== undefined && backend !== "mem0" && backend !== "markdown")
		throw new Error("memoryStore.backend must be mem0 or markdown")
	const mem0 = isRecord(value.mem0) ? (value.mem0 as NonNullable<DeviceSettings["memoryStore"]>["mem0"]) : undefined
	return mem0 || backend !== undefined
		? { ...(backend === undefined ? {} : { backend }), ...(mem0 ? { mem0 } : {}) }
		: undefined
}

function pickPostRunHook(value: unknown): DeviceSettings["postRunHook"] | undefined {
	if (!isRecord(value)) return undefined
	const playbookId = typeof value.playbookId === "string" ? value.playbookId.trim() : ""
	return playbookId ? { playbookId } : undefined
}

function pickUserPreferences(input: Record<string, unknown> | Partial<Settings>): Partial<UserPreferences> {
	const raw = input as Record<string, unknown>
	const workspace =
		typeof raw.workspace === "string" ? raw.workspace.trim() || defaultWorkspace() : defaultWorkspace()
	return {
		workspace,
		...(typeof raw.defaultBreathingPreset === "string"
			? { defaultBreathingPreset: raw.defaultBreathingPreset }
			: {}),
	}
}

function deviceSettingsFrom(input: Record<string, unknown> | Partial<DeviceSettings>): DeviceSettings {
	// SAFETY: deviceDefaults() is a plain JSON-shaped object, safe to deepMerge as a record.
	const merged = deepMerge(deviceDefaults() as unknown as Record<string, unknown>, input)
	const settings = pickDeviceSettings(merged) as DeviceSettings
	const { levels, defaultEffort } = reasoningOptions(settings)
	return { ...settings, reasoningLevels: [...new Set(levels)], defaultReasoningEffort: defaultEffort ?? "" }
}

function userPreferencesFrom(input: Record<string, unknown> | Partial<UserPreferences>): UserPreferences {
	// SAFETY: userPreferenceDefaults() is a plain JSON-shaped object, safe to deepMerge as a record.
	const merged = deepMerge(userPreferenceDefaults() as unknown as Record<string, unknown>, input)
	return pickUserPreferences(merged) as UserPreferences
}
