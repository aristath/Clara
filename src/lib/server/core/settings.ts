import { readFile, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { deepMerge } from "./overlay.ts"
import { userDataDir, userSettingsPath } from "./users.ts"
import { getAppHandle } from "./app-db/index.ts"
import { normalizeWorkspacePreference } from "./workspace-preference.ts"
import type { DeviceSettings, MCPServerConfig, Settings, UserPreferences } from "$lib/types/settings"

const DEVICE_SETTINGS_KEY = "device_settings"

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
	const pgvector = isRecord(value.pgvector) ? value.pgvector as NonNullable<DeviceSettings["memoryStore"]>["pgvector"] : undefined
	return pgvector ? { pgvector } : undefined
}

function pickPostRunHook(value: unknown): DeviceSettings["postRunHook"] | undefined {
	if (!isRecord(value)) return undefined
	const taskId = typeof value.taskId === "string" ? value.taskId.trim() : ""
	return taskId ? { taskId } : undefined
}

function pickUserPreferences(input: Record<string, unknown> | Partial<Settings>): Partial<UserPreferences> {
	const raw = input as Record<string, unknown>
	const workspace = typeof raw.workspace === "string"
		? normalizeWorkspacePreference(raw.workspace, userDataDir())
		: userDataDir()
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
