import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { env } from "$env/dynamic/private"

const SETTINGS_PATH = join(process.cwd(), "settings.json")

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
}

const defaults: Settings = {
	llmBaseUrl: env.LLM_BASE_URL ?? "http://localhost:8080/v1",
	llmApiKey: env.LLM_API_KEY ?? "local",
	defaultModel: "",
	mcpServers: [],
	contextSize: 0,
}

export async function loadSettings(): Promise<Settings> {
	try {
		const raw = await readFile(SETTINGS_PATH, "utf-8")
		return { ...defaults, ...JSON.parse(raw) }
	} catch (err: any) {
		if (err.code !== "ENOENT") console.error("settings.json parse error:", err.message)
		return { ...defaults }
	}
}

export async function saveSettings(settings: Settings): Promise<void> {
	await writeFile(SETTINGS_PATH, JSON.stringify(settings, null, 2))
}
