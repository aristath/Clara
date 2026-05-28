import { readFile, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { deepMerge } from "./overlay.ts"
import { userSettingsPath } from "./users.ts"
import { defaultWorkspace } from "./workspace.ts"
import { getAppHandle } from "./app-db/index.ts"
import { DEFAULT_ACTIVITY_HEARTBEAT_MS, normalizeActivityHeartbeatMs } from "$lib/activity-heartbeat"
import { normalizeAutonomySettings } from "$lib/autonomy-settings"
import { defaultToolIntentGuard, normalizeToolIntentGuard } from "$lib/tool-intent-guard"
import { defaultToolPermissions, normalizeToolPermissions } from "$lib/tool-permissions"
import { DEFAULT_URL_SUMMARIZER_BASE_URL, type DeviceSettings, type MCPServerConfig, type Settings, type UserPreferences } from "$lib/types/settings"

const DEVICE_SETTINGS_KEY = "device_settings"
const DEFAULT_WORKING_MEMORY_CONTEXT = {
	pastDays: 7,
	futureDays: 7,
}

function deviceDefaults(): DeviceSettings {
	return {
		llmBaseUrl: process.env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		llmApiKey: process.env.LLM_API_KEY ?? "local",
		defaultModel: "",
		urlSummarizerBaseUrl: DEFAULT_URL_SUMMARIZER_BASE_URL,
		activityHeartbeatMs: normalizeActivityHeartbeatMs(process.env.ACTIVITY_HEARTBEAT_MS ?? DEFAULT_ACTIVITY_HEARTBEAT_MS),
		mcpServers: [],
		toolPermissions: defaultToolPermissions(),
		toolIntentGuard: defaultToolIntentGuard(),
		autonomy: normalizeAutonomySettings(undefined),
		workingMemoryContext: DEFAULT_WORKING_MEMORY_CONTEXT,
	}
}

function userPreferenceDefaults(): UserPreferences {
	return {
		contextSize: 0,
		workspace: defaultWorkspace(),
	}
}

export async function loadSettings(): Promise<Settings> {
	return {
		...(await loadDeviceSettings()),
		...(await loadUserPreferences()),
	}
}

export async function loadDeviceSettings(): Promise<DeviceSettings> {
	const stored = getAppHandle().getAppSetting<Record<string, unknown>>(DEVICE_SETTINGS_KEY)
	return deviceSettingsFrom(stored ?? {})
}

export async function loadUserPreferences(): Promise<UserPreferences> {
	const userSettings = await loadJson(userSettingsPath())
	return userPreferencesFrom(userSettings)
}

export async function saveDeviceSettings(settings: DeviceSettings): Promise<void> {
	getAppHandle().setAppSetting(DEVICE_SETTINGS_KEY, deviceSettingsFrom(settings))
}

export async function saveUserPreferences(preferences: UserPreferences): Promise<void> {
	const path = userSettingsPath()
	mkdirSync(dirname(path), { recursive: true })
	await writeFile(path, JSON.stringify(userPreferencesFrom(preferences), null, 2))
}

async function loadJson(path: string): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await readFile(path, "utf-8"))
	} catch (err) {
		if (isMissingPathError(err)) return {}
		throw err
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object"
		&& err !== null
		&& "code" in err
		&& (err as { code?: unknown }).code === "ENOENT"
}

function pickDeviceSettings(input: Record<string, unknown> | Partial<Settings>): Partial<DeviceSettings> {
	const raw = input as Record<string, unknown>
	const postRunHook = pickPostRunHook(raw.postRunHook)
	const memoryStore = pickMemoryStore(raw.memoryStore)
	const workingMemoryContext = pickWorkingMemoryContext(raw.workingMemoryContext)
	const autonomy = pickAutonomySettings(raw.autonomy)
	return {
		...(typeof raw.llmBaseUrl === "string" ? { llmBaseUrl: raw.llmBaseUrl } : {}),
		...(typeof raw.llmApiKey === "string" ? { llmApiKey: raw.llmApiKey } : {}),
		...(typeof raw.defaultModel === "string" ? { defaultModel: raw.defaultModel } : {}),
		...(typeof raw.urlSummarizerBaseUrl === "string" ? { urlSummarizerBaseUrl: raw.urlSummarizerBaseUrl.trim() || DEFAULT_URL_SUMMARIZER_BASE_URL } : {}),
		...(raw.activityHeartbeatMs !== undefined ? { activityHeartbeatMs: normalizeActivityHeartbeatMs(raw.activityHeartbeatMs) } : {}),
		...(Array.isArray(raw.mcpServers) ? { mcpServers: raw.mcpServers as MCPServerConfig[] } : {}),
		...(raw.toolPermissions !== undefined ? { toolPermissions: normalizeToolPermissions(raw.toolPermissions) } : {}),
		...(raw.toolIntentGuard !== undefined ? { toolIntentGuard: normalizeToolIntentGuard(raw.toolIntentGuard) } : {}),
		...(autonomy ? { autonomy } : {}),
		...(postRunHook ? { postRunHook } : {}),
		...(workingMemoryContext ? { workingMemoryContext } : {}),
		...(memoryStore ? { memoryStore } : {}),
	}
}

function pickAutonomySettings(value: unknown): DeviceSettings["autonomy"] | undefined {
	if (!isRecord(value)) return undefined
	return normalizeAutonomySettings(value)
}

function pickWorkingMemoryContext(value: unknown): DeviceSettings["workingMemoryContext"] | undefined {
	if (!isRecord(value)) return undefined
	const result: NonNullable<DeviceSettings["workingMemoryContext"]> = {}
	result.pastDays = isFiniteNumber(value.pastDays) ? Math.max(0, value.pastDays) : DEFAULT_WORKING_MEMORY_CONTEXT.pastDays
	result.futureDays = isFiniteNumber(value.futureDays) ? Math.max(0, value.futureDays) : DEFAULT_WORKING_MEMORY_CONTEXT.futureDays
	return result
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value)
}

function pickMemoryStore(value: unknown): DeviceSettings["memoryStore"] | undefined {
	if (!isRecord(value)) return undefined
	const mem0 = isRecord(value.mem0) ? value.mem0 as NonNullable<DeviceSettings["memoryStore"]>["mem0"] : undefined
	return mem0 ? { mem0 } : undefined
}

function pickPostRunHook(value: unknown): DeviceSettings["postRunHook"] | undefined {
	if (!isRecord(value)) return undefined
	const taskId = typeof value.taskId === "string" ? value.taskId.trim() : ""
	return taskId ? { taskId } : undefined
}

function pickUserPreferences(input: Record<string, unknown> | Partial<Settings>): Partial<UserPreferences> {
	const raw = input as Record<string, unknown>
	const workspace = typeof raw.workspace === "string"
		? (raw.workspace.trim() || defaultWorkspace())
		: defaultWorkspace()
	return {
		...(typeof raw.contextSize === "number" ? { contextSize: raw.contextSize } : {}),
		workspace,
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
