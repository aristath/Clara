import { readFile, writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { env } from "$env/dynamic/private"
import { OVERLAY_DIR, deepMerge } from "./overlay"
import { WORKSPACE_DIR } from "./workspace"

const CORE_SETTINGS_PATH = join(process.cwd(), "settings.json")
const OVERLAY_SETTINGS_PATH = join(OVERLAY_DIR, "settings.json")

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
	postRunHook?: { workflowId: string }
}

const defaults: Settings = {
	llmBaseUrl: env.LLM_BASE_URL ?? "http://localhost:8080/v1",
	llmApiKey: env.LLM_API_KEY ?? "local",
	defaultModel: "",
	mcpServers: [],
	contextSize: 0,
	workspace: WORKSPACE_DIR,
}

export async function loadSettings(): Promise<Settings> {
	const coreSettings = await loadCoreSettings()
	const overlaySettings = await loadOverlaySettings()
	return deepMerge(coreSettings, overlaySettings) as unknown as Settings
}

async function loadCoreSettings(): Promise<Record<string, unknown>> {
	try {
		const raw = await readFile(CORE_SETTINGS_PATH, "utf-8")
		return { ...defaults, ...JSON.parse(raw) }
	} catch {
		return { ...defaults }
	}
}

async function loadOverlaySettings(): Promise<Record<string, unknown>> {
	try {
		const raw = await readFile(OVERLAY_SETTINGS_PATH, "utf-8")
		return JSON.parse(raw)
	} catch {
		return {}
	}
}

export async function saveSettings(settings: Settings): Promise<void> {
	mkdirSync(OVERLAY_DIR, { recursive: true })
	await writeFile(OVERLAY_SETTINGS_PATH, JSON.stringify(settings, null, 2))
}
