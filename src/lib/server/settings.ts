import { readFile, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { deepMerge } from "./overlay.ts"
import { SHARED_DIR, userDataDir, userSettingsPath } from "./user-context.ts"
import { getAppHandle } from "./app-db"

const CORE_SETTINGS_PATH = join(process.cwd(), "settings.json")
const SHARED_SETTINGS_PATH = join(SHARED_DIR, "settings.json")
const DEVICE_SETTINGS_KEY = "device_settings"

export interface MCPServerConfig {
	name: string
	command: string
	args?: string[]
	env?: Record<string, string>
}

export interface DeviceSettings {
	llmBaseUrl: string
	llmApiKey: string
	defaultModel: string
	mcpServers: MCPServerConfig[]
	postRunHook?: { taskId: string }
	memoryStore?: {
		mem0?: {
			userId?: string
			collectionName?: string
			vectorStoreProvider?: string
			vectorStoreConfig?: Record<string, unknown>
			vectorDbPath?: string
			historyDbPath?: string
			disableHistory?: boolean
			infer?: boolean
			embeddingModel?: string
			embeddingBaseUrl?: string
			embeddingApiKey?: string
			embeddingDims?: number
			llmModel?: string
			llmBaseUrl?: string
			llmApiKey?: string
			duplicateThreshold?: number
		}
	}
}

export interface UserPreferences {
	contextSize: number  // tokens; 0 = compaction disabled
	workspace: string  // path resolved when expanding @/ in tool args; defaults to the user data dir
	memoryContext?: {
		enabled?: boolean
		limit?: number
		minScore?: number
		maxChars?: number
		timeoutMs?: number
	}
}

export interface Settings extends DeviceSettings, UserPreferences {}

function deviceDefaults(): DeviceSettings {
	return {
		llmBaseUrl: process.env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		llmApiKey: process.env.LLM_API_KEY ?? "local",
		defaultModel: "",
		mcpServers: [],
	}
}

function userPreferenceDefaults(): UserPreferences {
	return {
		contextSize: 0,
		workspace: userDataDir(),
	}
}

export async function loadSettings(): Promise<Settings> {
	return {
		...(await loadDeviceSettings()),
		...(await loadUserPreferences()),
	}
}

export async function loadDeviceSettings(): Promise<DeviceSettings> {
	const coreSettings = await loadCoreSettings()
	const sharedSettings = await loadJson(SHARED_SETTINGS_PATH)
	const stored = getAppHandle().getAppSetting<Record<string, unknown>>(DEVICE_SETTINGS_KEY)
	if (stored) {
		const migrated = deviceSettingsFrom(stored)
		if (needsStoredDeviceSettingsRewrite(stored, migrated)) {
			getAppHandle().setAppSetting(DEVICE_SETTINGS_KEY, migrated)
		}
		return migrated
	}

	const userSettings = await loadJson(userSettingsPath())
	const fileBackedSettings = pickDeviceSettings(deepMerge(deepMerge(coreSettings, sharedSettings), userSettings))
	const normalized = deviceSettingsFrom(fileBackedSettings)
	getAppHandle().setAppSetting(DEVICE_SETTINGS_KEY, normalized)
	return normalized
}

export async function loadUserPreferences(): Promise<UserPreferences> {
	const userSettings = await loadJson(userSettingsPath())
	return userPreferencesFrom(userSettings)
}

async function loadCoreSettings(): Promise<Record<string, unknown>> {
	try {
		const raw = await readFile(CORE_SETTINGS_PATH, "utf-8")
		return { ...deviceDefaults(), ...userPreferenceDefaults(), ...JSON.parse(raw) }
	} catch {
		return { ...deviceDefaults(), ...userPreferenceDefaults() }
	}
}

export async function saveSettings(settings: Settings): Promise<void> {
	await saveDeviceSettings(pickDeviceSettings(settings))
	await saveUserPreferences(pickUserPreferences(settings))
}

export async function saveDeviceSettings(settings: Partial<DeviceSettings>): Promise<void> {
	getAppHandle().setAppSetting(DEVICE_SETTINGS_KEY, deviceSettingsFrom(settings))
}

export async function saveUserPreferences(preferences: Partial<UserPreferences>): Promise<void> {
	const path = userSettingsPath()
	mkdirSync(dirname(path), { recursive: true })
	await writeFile(path, JSON.stringify(userPreferencesFrom(preferences), null, 2))
}

async function loadJson(path: string): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await readFile(path, "utf-8"))
	} catch {
		return {}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function pickDeviceSettings(input: Record<string, unknown> | Partial<Settings>): Partial<DeviceSettings> {
	const raw = input as Record<string, unknown>
	const postRunHook = pickPostRunHook(raw.postRunHook)
	const memoryStore = pickMemoryStore(raw.memoryStore)
	return {
		...(typeof raw.llmBaseUrl === "string" ? { llmBaseUrl: raw.llmBaseUrl } : {}),
		...(typeof raw.llmApiKey === "string" ? { llmApiKey: raw.llmApiKey } : {}),
		...(typeof raw.defaultModel === "string" ? { defaultModel: raw.defaultModel } : {}),
		...(Array.isArray(raw.mcpServers) ? { mcpServers: raw.mcpServers as MCPServerConfig[] } : {}),
		...(postRunHook ? { postRunHook } : {}),
		...(memoryStore ? { memoryStore } : {}),
	}
}

function pickMemoryStore(value: unknown): DeviceSettings["memoryStore"] | undefined {
	if (!isRecord(value)) return undefined
	const mem0 = isRecord(value.mem0) ? value.mem0 as NonNullable<DeviceSettings["memoryStore"]>["mem0"] : undefined
	return mem0 ? { mem0 } : undefined
}

function pickPostRunHook(value: unknown): DeviceSettings["postRunHook"] | undefined {
	if (!isRecord(value)) return undefined
	const taskId = typeof value.taskId === "string"
		? value.taskId.trim()
		: typeof value.pipelineId === "string"
			? value.pipelineId.trim()
			: ""
	return taskId ? { taskId } : undefined
}

function needsStoredDeviceSettingsRewrite(raw: Record<string, unknown>, normalized: DeviceSettings): boolean {
	const hook = isRecord(raw.postRunHook) ? raw.postRunHook : null
	const memoryStore = isRecord(raw.memoryStore) ? raw.memoryStore : null
	return Boolean(
		(hook && !("taskId" in hook) && normalized.postRunHook?.taskId)
		|| (memoryStore && "backend" in memoryStore),
	)
}

function pickUserPreferences(input: Record<string, unknown> | Partial<Settings>): Partial<UserPreferences> {
	const raw = input as Record<string, unknown>
	return {
		...(typeof raw.contextSize === "number" ? { contextSize: raw.contextSize } : {}),
		...(typeof raw.workspace === "string" ? { workspace: raw.workspace } : {}),
		...(isRecord(raw.memoryContext) ? { memoryContext: raw.memoryContext as UserPreferences["memoryContext"] } : {}),
	}
}

function deviceSettingsFrom(input: Record<string, unknown> | Partial<DeviceSettings>): DeviceSettings {
	const merged = deepMerge(deviceDefaults() as unknown as Record<string, unknown>, input as Record<string, unknown>)
	return pickDeviceSettings(merged as Record<string, unknown>) as DeviceSettings
}

function userPreferencesFrom(input: Record<string, unknown> | Partial<UserPreferences>): UserPreferences {
	const merged = deepMerge(userPreferenceDefaults() as unknown as Record<string, unknown>, input as Record<string, unknown>)
	return pickUserPreferences(merged as Record<string, unknown>) as UserPreferences
}
