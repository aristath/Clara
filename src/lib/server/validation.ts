import type { Settings, MCPServerConfig } from "./settings"
import { WORKSPACE_DIR } from "./workspace"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	return value
}

function asStringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${field} must be an array of strings`)
	}
	return value
}

function validateMCPServerConfig(value: unknown, index: number): MCPServerConfig {
	if (!isRecord(value)) throw new Error(`mcpServers[${index}] must be an object`)
	let env: Record<string, string> | undefined
	if (value.env !== undefined) {
		if (!isRecord(value.env)) throw new Error(`mcpServers[${index}].env must be an object`)
		env = {}
		for (const [key, raw] of Object.entries(value.env)) {
			if (typeof raw !== "string") throw new Error(`mcpServers[${index}].env.${key} must be a string`)
			env[key] = raw
		}
	}
	return {
		name: asString(value.name, `mcpServers[${index}].name`).trim(),
		command: asString(value.command, `mcpServers[${index}].command`).trim(),
		args: value.args === undefined ? undefined : asStringArray(value.args, `mcpServers[${index}].args`),
		env,
	}
}

export function validateSettings(input: unknown): Settings {
	if (!isRecord(input)) throw new Error("Settings payload must be an object")
	const mcpServers = Array.isArray(input.mcpServers) ? input.mcpServers.map(validateMCPServerConfig) : []
	const rawWorkspace = typeof input.workspace === "string" ? input.workspace.trim() : ""
	const result: Settings = {
		llmBaseUrl: asString(input.llmBaseUrl ?? "", "llmBaseUrl"),
		llmApiKey: asString(input.llmApiKey ?? "", "llmApiKey"),
		defaultModel: asString(input.defaultModel ?? "", "defaultModel"),
		contextSize: typeof input.contextSize === "number" ? Math.max(0, Math.floor(input.contextSize)) : 0,
		workspace: rawWorkspace || WORKSPACE_DIR,
		mcpServers,
	}
	if (isRecord(input.postRunHook)) {
		result.postRunHook = { pipelineId: asString(input.postRunHook.pipelineId, "postRunHook.pipelineId") }
	}
	if (isRecord(input.memoryContext)) {
		const memoryContext: Settings["memoryContext"] = {}
		if (typeof input.memoryContext.enabled === "boolean") memoryContext.enabled = input.memoryContext.enabled
		if (typeof input.memoryContext.limit === "number") memoryContext.limit = Math.max(1, Math.floor(input.memoryContext.limit))
		if (typeof input.memoryContext.minScore === "number") memoryContext.minScore = input.memoryContext.minScore
		if (typeof input.memoryContext.maxChars === "number") memoryContext.maxChars = Math.max(200, Math.floor(input.memoryContext.maxChars))
		if (typeof input.memoryContext.timeoutMs === "number") memoryContext.timeoutMs = Math.max(100, Math.floor(input.memoryContext.timeoutMs))
		result.memoryContext = memoryContext
	}
	if (isRecord(input.memoryStore)) {
		const backend = input.memoryStore.backend === "mem0" ? "mem0" : "openmemory"
		const memoryStore: Settings["memoryStore"] = { backend }
		if (isRecord(input.memoryStore.mem0)) {
			const raw = input.memoryStore.mem0
			const mem0: NonNullable<Settings["memoryStore"]>["mem0"] = {}
			for (const key of [
				"userId",
				"collectionName",
				"vectorStoreProvider",
				"vectorDbPath",
				"historyDbPath",
				"embeddingModel",
				"embeddingBaseUrl",
				"embeddingApiKey",
				"llmModel",
				"llmBaseUrl",
				"llmApiKey",
			] as const) {
				if (typeof raw[key] === "string") mem0[key] = raw[key].trim()
			}
			if (isRecord(raw.vectorStoreConfig)) mem0.vectorStoreConfig = raw.vectorStoreConfig
			if (typeof raw.disableHistory === "boolean") mem0.disableHistory = raw.disableHistory
			if (typeof raw.infer === "boolean") mem0.infer = raw.infer
			if (typeof raw.embeddingDims === "number") mem0.embeddingDims = Math.max(1, Math.floor(raw.embeddingDims))
			if (typeof raw.duplicateThreshold === "number") mem0.duplicateThreshold = Math.max(0, Math.min(1, raw.duplicateThreshold))
			memoryStore.mem0 = mem0
		}
		result.memoryStore = memoryStore
	}
	return result
}
