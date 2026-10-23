import type { DeviceSettings, MCPServerConfig, UserPreferences } from "$lib/types/settings"
import {
	DEFAULT_ACTIVITY_HEARTBEAT_MS,
	reasoningOptions,
	MCP_SERVER_DESCRIPTION_MAX_LENGTH,
	MCP_SERVER_TITLE_MAX_LENGTH,
	normalizeActivityHeartbeatMs,
	normalizeAutonomySettings,
	normalizeToolIntentGuard,
	normalizeToolPermissions,
} from "@clara/shared"
import { defaultWorkspace } from "./workspace"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	return value
}

function asBoundedString(value: unknown, field: string, maxLength: number): string {
	const result = asString(value, field).trim()
	if (result.length > maxLength) throw new Error(`${field} must be at most ${maxLength} characters`)
	return result
}

function asStringArray(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${field} must be an array of strings`)
	}
	return value as string[]
}

function asStringRecord(value: unknown, field: string): Record<string, string> {
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	const out: Record<string, string> = {}
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw !== "string") throw new Error(`${field}.${key} must be a string`)
		out[key] = raw
	}
	return out
}

function validateMCPServerConfig(value: unknown, index: number): MCPServerConfig {
	if (!isRecord(value)) throw new Error(`mcpServers[${index}] must be an object`)
	const name = asString(value.name, `mcpServers[${index}].name`).trim()
	if (value.group !== undefined && (typeof value.group !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(value.group)))
		throw new Error(`mcpServers[${index}].group must be a lowercase group identifier of 1 to 64 characters`)
	const discovery = {
		...(value.group === undefined ? {} : { group: value.group }),
		...(value.title === undefined
			? {}
			: {
					title: asBoundedString(value.title, `mcpServers[${index}].title`, MCP_SERVER_TITLE_MAX_LENGTH),
				}),
		...(value.description === undefined
			? {}
			: {
					description: asBoundedString(
						value.description,
						`mcpServers[${index}].description`,
						MCP_SERVER_DESCRIPTION_MAX_LENGTH,
					),
				}),
	}
	const transport = typeof value.transport === "string" ? value.transport.trim() : undefined
	if (transport !== undefined && !["stdio", "http", "http-adapter"].includes(transport)) {
		throw new Error(`mcpServers[${index}].transport must be stdio, http, or http-adapter`)
	}
	if (transport === "http" || transport === "http-adapter" || value.url !== undefined) {
		const headers =
			value.headers === undefined ? undefined : asStringRecord(value.headers, `mcpServers[${index}].headers`)
		return {
			name,
			...discovery,
			transport: transport === "http-adapter" ? "http-adapter" : "http",
			url: asString(value.url, `mcpServers[${index}].url`).trim(),
			headers,
		}
	}
	let env: Record<string, string> | undefined
	if (value.env !== undefined) {
		env = asStringRecord(value.env, `mcpServers[${index}].env`)
	}
	return {
		name,
		...discovery,
		transport: "stdio",
		command: asString(value.command, `mcpServers[${index}].command`).trim(),
		args: value.args === undefined ? undefined : asStringArray(value.args, `mcpServers[${index}].args`),
		env,
	}
}

export function validateDeviceSettings(input: unknown): DeviceSettings {
	if (!isRecord(input)) throw new Error("Settings payload must be an object")
	if (!Array.isArray(input.mcpServers)) throw new Error("mcpServers must be an array")
	const mcpServers = input.mcpServers.map(validateMCPServerConfig)
	if (new Set(mcpServers.map((server) => server.name)).size !== mcpServers.length) {
		throw new Error("mcpServers names must be unique")
	}
	const result: DeviceSettings = {
		llmBaseUrl: asString(input.llmBaseUrl, "llmBaseUrl"),
		llmApiKey: asString(input.llmApiKey, "llmApiKey"),
		defaultModel: asString(input.defaultModel, "defaultModel"),
		activityHeartbeatMs: normalizeActivityHeartbeatMs(input.activityHeartbeatMs ?? DEFAULT_ACTIVITY_HEARTBEAT_MS),
		mcpServers,
	}
	if (input.innerVoiceModel !== undefined) {
		const model = asString(input.innerVoiceModel, "innerVoiceModel").trim()
		if (!model) throw new Error("innerVoiceModel must not be empty")
		result.innerVoiceModel = model
	}
	if (input.contextSize !== undefined) {
		if (typeof input.contextSize !== "number" || !Number.isSafeInteger(input.contextSize) || input.contextSize < 0)
			throw new Error("contextSize must be a nonnegative integer")
		result.contextSize = input.contextSize
	}
	if (input.memoryContext !== undefined && !isRecord(input.memoryContext))
		throw new Error("memoryContext must be an object")

	if (isRecord(input.memoryContext)) {
		const memoryContext: DeviceSettings["memoryContext"] = {}
		if (typeof input.memoryContext.enabled === "boolean") memoryContext.enabled = input.memoryContext.enabled
		if (typeof input.memoryContext.limit === "number")
			memoryContext.limit = Math.max(1, Math.floor(input.memoryContext.limit))
		if (typeof input.memoryContext.minScore === "number") memoryContext.minScore = input.memoryContext.minScore
		if (typeof input.memoryContext.maxChars === "number")
			memoryContext.maxChars = Math.max(200, Math.floor(input.memoryContext.maxChars))
		if (typeof input.memoryContext.timeoutMs === "number")
			memoryContext.timeoutMs = Math.max(100, Math.floor(input.memoryContext.timeoutMs))
		for (const side of ["user", "assistant"] as const) {
			const value = input.memoryContext[side]
			if (!isRecord(value)) continue
			const policy: { limit?: number; minScore?: number } = {}
			if (typeof value.limit === "number" && Number.isFinite(value.limit))
				policy.limit = Math.max(0, Math.min(100, Math.floor(value.limit)))
			if (typeof value.minScore === "number" && Number.isFinite(value.minScore))
				policy.minScore = Math.max(-1, Math.min(1, value.minScore))
			memoryContext[side] = policy
		}
		result.memoryContext = memoryContext
	}
	if (input.presenceContextMessages !== undefined) {
		const count = input.presenceContextMessages
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
			throw new Error("presenceContextMessages must be a nonnegative integer")
		result.presenceContextMessages = count
	}
	if (input.chatCompaction !== undefined) {
		if (!isRecord(input.chatCompaction)) throw new Error("chatCompaction must be an object")
		const { recentMessages, model, prompt } = input.chatCompaction
		if (typeof recentMessages !== "number" || !Number.isSafeInteger(recentMessages) || recentMessages < 0)
			throw new Error("chatCompaction.recentMessages must be a nonnegative integer")
		const selectedModel = asString(model, "chatCompaction.model").trim()
		const instruction = asString(prompt, "chatCompaction.prompt").trim()
		if (!selectedModel || !instruction) throw new Error("Compaction model and prompt must not be empty")
		result.chatCompaction = { recentMessages, model: selectedModel, prompt: instruction }
	}
	if (input.reasoningLevels !== undefined) {
		const levels = asStringArray(input.reasoningLevels, "reasoningLevels").map((level) => level.trim())
		if (levels.some((level) => !level || level.includes(",")))
			throw new Error("reasoningLevels must contain nonempty labels without commas")
		result.reasoningLevels = [...new Set(levels)]
	}
	if (input.defaultReasoningEffort !== undefined) {
		const effort = asString(input.defaultReasoningEffort, "defaultReasoningEffort").trim()
		const { levels } = reasoningOptions(result)
		if (effort && !levels.includes(effort)) throw new Error("defaultReasoningEffort must be one of reasoningLevels")
		result.defaultReasoningEffort = effort
	}
	if (input.urlSummarizerBaseUrl !== undefined) {
		result.urlSummarizerBaseUrl = asString(input.urlSummarizerBaseUrl, "urlSummarizerBaseUrl").trim()
	}
	if (input.audioInputDevice !== undefined) {
		const name = asString(input.audioInputDevice, "audioInputDevice").trim()
		if (name.length > 512 || (name !== "" && !/^[a-zA-Z0-9_.:-]+$/.test(name)))
			throw new Error("audioInputDevice must be a stable microphone source name")
		result.audioInputDevice = name
	}
	if (input.audioOutputDevice !== undefined) {
		const name = asString(input.audioOutputDevice, "audioOutputDevice").trim()
		if (name.length > 512 || (name !== "" && !/^[a-zA-Z0-9_.:-]+$/.test(name)))
			throw new Error("audioOutputDevice must be a stable audio sink name")
		result.audioOutputDevice = name
	}
	if (input.audioAutoPlay !== undefined) {
		if (typeof input.audioAutoPlay !== "boolean") throw new Error("audioAutoPlay must be a boolean")
		result.audioAutoPlay = input.audioAutoPlay
	}
	for (const field of ["speechVolume", "breathingVolume"] as const) {
		const value = input[field]
		if (value === undefined) continue
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
			throw new Error(`${field} must be a number between 0 and 1`)
		result[field] = value
	}
	if (input.wakeWord !== undefined) {
		if (!isRecord(input.wakeWord)) throw new Error("wakeWord must be an object")
		const wake = input.wakeWord
		if (typeof wake.enabled !== "boolean") throw new Error("wakeWord.enabled must be a boolean")
		const phrase = asString(wake.phrase, "wakeWord.phrase").trim()
		if (!/^[A-Za-z][A-Za-z ':-]{0,63}$/.test(phrase))
			throw new Error("Wake phrase must be 1-64 English letters, spaces or punctuation")
		const sessionId = asString(wake.sessionId, "wakeWord.sessionId").trim()
		if (sessionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId))
			throw new Error("Select a valid voice chat")
		if (wake.enabled && !sessionId) throw new Error("Select a chat before enabling wake-word listening")
		if (
			typeof wake.threshold !== "number" ||
			!Number.isFinite(wake.threshold) ||
			wake.threshold < 0.1 ||
			wake.threshold > 0.9
		)
			throw new Error("Wake threshold must be 0.1-0.9")
		if (wake.mode !== undefined && wake.mode !== "wake" && wake.mode !== "always-on")
			throw new Error("Invalid listening mode")
		result.wakeWord = {
			...(wake.mode ? { mode: wake.mode } : {}),
			enabled: wake.enabled,
			phrase,
			sessionId,
			threshold: wake.threshold,
		}
	}
	if (input.browserSearchBaseUrl !== undefined) {
		result.browserSearchBaseUrl = asString(input.browserSearchBaseUrl, "browserSearchBaseUrl").trim()
	}
	if (input.toolPermissions !== undefined) {
		result.toolPermissions = normalizeToolPermissions(input.toolPermissions)
	}
	if (input.toolIntentGuard !== undefined) {
		result.toolIntentGuard = normalizeToolIntentGuard(input.toolIntentGuard)
	}
	if (input.autonomy !== undefined) {
		result.autonomy = normalizeAutonomySettings(input.autonomy)
	}
	if (isRecord(input.postRunHook)) {
		result.postRunHook = { playbookId: asString(input.postRunHook.playbookId, "postRunHook.playbookId") }
	}
	if (isRecord(input.soulUpdate)) {
		result.soulUpdate = { enabled: input.soulUpdate.enabled !== false }
	}
	if (isRecord(input.pipe)) {
		const pipe: { enabled?: boolean; port?: number } = { enabled: input.pipe.enabled !== false }
		if (
			typeof input.pipe.port === "number" &&
			Number.isInteger(input.pipe.port) &&
			input.pipe.port > 0 &&
			input.pipe.port < 65536
		) {
			pipe.port = input.pipe.port
		}
		result.pipe = pipe
	}
	if (isRecord(input.memoryStore)) {
		// Retain legacy settings for editing; runtime operations require explicit Markdown selection.
		const backend = input.memoryStore.backend
		if (backend !== undefined && backend !== "mem0" && backend !== "markdown")
			throw new Error("memoryStore.backend must be mem0 or markdown")
		const raw: Record<string, unknown> = isRecord(input.memoryStore.mem0) ? input.memoryStore.mem0 : {}
		const mem0: NonNullable<DeviceSettings["memoryStore"]>["mem0"] = {}
		for (const key of [
			"userId",
			"collectionName",
			"vectorStoreProvider",
			"embedderProvider",
			"embeddingModel",
			"embeddingBaseUrl",
			"embeddingApiKey",
			"llmProvider",
			"llmModel",
			"llmBaseUrl",
			"llmApiKey",
		] as const) {
			if (typeof raw[key] === "string") mem0[key] = raw[key].trim()
		}
		if (isRecord(raw.vectorStoreConfig)) mem0.vectorStoreConfig = raw.vectorStoreConfig
		if (typeof raw.embeddingDims === "number") mem0.embeddingDims = Math.max(1, Math.floor(raw.embeddingDims))
		if (typeof raw.disableHistory === "boolean") mem0.disableHistory = raw.disableHistory
		if (typeof raw.infer === "boolean") mem0.infer = raw.infer
		if (typeof raw.duplicateThreshold === "number")
			mem0.duplicateThreshold = Math.max(0, Math.min(1, raw.duplicateThreshold))
		result.memoryStore = { ...(backend === undefined ? {} : { backend }), mem0 }
	}
	return result
}

export function validateUserPreferences(input: unknown): UserPreferences {
	if (!isRecord(input)) throw new Error("User preferences payload must be an object")
	if ("contextSize" in input || "memoryContext" in input)
		throw new Error(
			"contextSize and memoryContext are shared device settings; save them through /api/settings/device",
		)
	const rawWorkspace = asString(input.workspace, "workspace").trim()
	const result: UserPreferences = {
		workspace: rawWorkspace || defaultWorkspace(),
	}
	if (input.defaultBreathingPreset !== undefined) {
		const filename = asString(input.defaultBreathingPreset, "defaultBreathingPreset")
		if (
			filename !== "" &&
			!/^[a-z0-9-]{1,100}\.wav$/.test(filename) &&
			!/^sfx:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(filename)
		)
			throw new Error("defaultBreathingPreset must be a saved breathing or sound preset")
		result.defaultBreathingPreset = filename
	}
	return result
}
