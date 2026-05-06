import { readFile, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { env } from "$env/dynamic/private"
import { deepMerge } from "./overlay"
import { SHARED_DIR, userDataDir, userSettingsPath } from "./user-context"

const CORE_SETTINGS_PATH = join(process.cwd(), "settings.json")
const SHARED_SETTINGS_PATH = join(SHARED_DIR, "settings.json")

export interface MCPServerConfig {
	name: string
	command: string
	args?: string[]
	env?: Record<string, string>
}

export interface Settings {
	llmBaseUrl: string
	llmApiKey: string
	defaultModel: string
	mcpServers: MCPServerConfig[]
	contextSize: number  // tokens; 0 = compaction disabled
	workspace: string  // path resolved when expanding @/ in tool args; defaults to ~/.assistant
	postRunHook?: { pipelineId: string }
	memoryContext?: {
		enabled?: boolean
		limit?: number
		minScore?: number
		maxChars?: number
		timeoutMs?: number
	}
	memoryStore?: {
		backend?: "openmemory" | "mem0"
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

function defaults(): Settings {
	return {
		llmBaseUrl: env.LLM_BASE_URL ?? "http://localhost:8080/v1",
		llmApiKey: env.LLM_API_KEY ?? "local",
		defaultModel: "",
		mcpServers: [],
		contextSize: 0,
		workspace: userDataDir(),
	}
}

export async function loadSettings(): Promise<Settings> {
	const coreSettings = await loadCoreSettings()
	const sharedSettings = await loadJson(SHARED_SETTINGS_PATH)
	const userSettings = await loadJson(userSettingsPath())
	return deepMerge(
		deepMerge(coreSettings, sharedSettings),
		userSettings,
	) as unknown as Settings
}

async function loadCoreSettings(): Promise<Record<string, unknown>> {
	try {
		const raw = await readFile(CORE_SETTINGS_PATH, "utf-8")
		return { ...defaults(), ...JSON.parse(raw) }
	} catch {
		return { ...defaults() }
	}
}

export async function saveSettings(settings: Settings): Promise<void> {
	const path = userSettingsPath()
	mkdirSync(dirname(path), { recursive: true })
	await writeFile(path, JSON.stringify(settings, null, 2))
}

async function loadJson(path: string): Promise<Record<string, unknown>> {
	try {
		return JSON.parse(await readFile(path, "utf-8"))
	} catch {
		return {}
	}
}
