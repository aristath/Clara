import {
	DEFAULT_ACTIVITY_HEARTBEAT_MS,
	DEFAULT_AUTONOMY_SETTINGS as DEFAULT_AUTONOMY,
	DEFAULT_PRESENCE_CONTEXT_MESSAGES,
	resolveChatCompaction,
	firstNonEmpty,
	normalizeToolIntentGuard,
	phrasesFromText,
	phrasesToText,
	normalizeToolPermissions,
	parseReasoningLevels,
	reasoningOptions,
	coreSoul,
	composeSoul,
	type AutonomySettings,
	type DeviceSettings,
	type Identity,
	type SoulDefinition,
	type MCPServerConfig,
	type Settings,
	type ToolCatalogItem,
	type UserPreferences,
} from "@clara/shared"
import { memorySettingsDraft, memoryStoreFromDraft } from "../memory/settings"
const MILLISECONDS_PER_MINUTE = 60_000
export type SettingsDraft = ReturnType<typeof draftFromSettings>
export function draftFromSettings(settings: Settings, identity: Identity) {
	const autonomy = normalizeAutonomy(settings.autonomy)
	const toolIntentGuard = normalizeToolIntentGuard(settings.toolIntentGuard)
	return {
		llmBaseUrl: settings.llmBaseUrl ?? "",
		llmApiKey: settings.llmApiKey ?? "",
		defaultModel: settings.defaultModel ?? "",
		innerVoiceModel: settings.innerVoiceModel ?? "subconcious",
		chatCompaction: resolveChatCompaction(settings.chatCompaction),
		presenceContextMessages: settings.presenceContextMessages ?? DEFAULT_PRESENCE_CONTEXT_MESSAGES,
		reasoningLevels: reasoningOptions(settings).levels.join(", "),
		defaultReasoningEffort: reasoningOptions(settings).defaultEffort ?? "",
		urlSummarizerBaseUrl: settings.urlSummarizerBaseUrl ?? "",
		browserSearchBaseUrl: settings.browserSearchBaseUrl ?? "",
		audioInputDevices: settings.audioInputDevices ?? [],
		audioOutputDevices: settings.audioOutputDevices ?? [],
		audioAutoPlay: settings.audioAutoPlay !== false,
		speechVolume: settings.speechVolume ?? 1,
		breathingVolume: settings.breathingVolume ?? 0.25,
		defaultBreathingPreset: settings.defaultBreathingPreset ?? "",
		wakeEnabled: settings.wakeWord?.enabled ?? false,
		wakePhrase: settings.wakeWord?.phrase ?? "Clara",
		wakeSessionId: settings.wakeWord?.sessionId ?? "",
		wakeThreshold: settings.wakeWord?.threshold ?? 0.1,
		activityHeartbeatMs: settings.activityHeartbeatMs ?? DEFAULT_ACTIVITY_HEARTBEAT_MS,
		contextSize: settings.contextSize ?? 0,
		workspace: settings.workspace ?? "",
		soulUpdateEnabled: settings.soulUpdate?.enabled !== false,
		soulDefinition: structuredClone(identity.soulDefinition ?? coreSoul(identity.soul ?? "")),
		user: identity.user ?? "",
		genericAutonomyEnabled: autonomy.generic.enabled,
		genericAutonomyIntervalMs: autonomy.generic.intervalMs,
		genericAutonomyMinIdleMs: autonomy.generic.minIdleMs,
		userAutonomyEnabled: autonomy.user.enabled,
		userAutonomyIntervalMs: autonomy.user.intervalMs,
		userAutonomyMinIdleMs: autonomy.user.minIdleMs,
		...memorySettingsDraft(settings),
		mcpServers: (settings.mcpServers ?? []).map((server) => cloneServer(server)),
		toolPermissions: normalizeToolPermissions(settings.toolPermissions),
		toolIntentGuardEnabled: toolIntentGuard.enabled,
		toolIntentPreTurnPhrases: phrasesToText(toolIntentGuard.preTurnPhrases),
		toolIntentPostTurnPhrases: phrasesToText(toolIntentGuard.postTurnPhrases),
		toolIntentPreTurnNotice: toolIntentGuard.preTurnNotice,
		toolIntentPostTurnNotice: toolIntentGuard.postTurnNotice,
	}
}

export function payloadFromDraft(
	draft: SettingsDraft,
	source: Settings,
): {
	device: DeviceSettings
	preferences: UserPreferences
	identity: Identity & { soulDefinition: SoulDefinition }
} {
	const device: DeviceSettings = {
		audioInputDevices: draft.audioInputDevices,
		audioOutputDevices: draft.audioOutputDevices,
		audioAutoPlay: draft.audioAutoPlay,
		speechVolume: draft.speechVolume,
		breathingVolume: draft.breathingVolume,
		wakeWord: {
			enabled: draft.wakeEnabled,
			phrase: draft.wakePhrase,
			sessionId: draft.wakeSessionId,
			threshold: draft.wakeThreshold,
		},
		llmBaseUrl: draft.llmBaseUrl,
		llmApiKey: draft.llmApiKey,
		defaultModel: draft.defaultModel,
		contextSize: Math.max(0, Math.floor(draft.contextSize)),

		memoryContext: {
			enabled: draft.memoryContextEnabled,
			user: { limit: draft.memoryContextUserLimit, minScore: draft.memoryContextUserMinScore },
			assistant: { limit: draft.memoryContextAssistantLimit, minScore: draft.memoryContextAssistantMinScore },
			timeoutMs: Math.max(100, Math.floor(draft.memoryContextTimeoutMs)),
		},
		innerVoiceModel: draft.innerVoiceModel.trim() || "subconcious",
		chatCompaction: draft.chatCompaction,
		presenceContextMessages: draft.presenceContextMessages,
		reasoningLevels: parseReasoningLevels(draft.reasoningLevels),
		defaultReasoningEffort:
			reasoningOptions({
				reasoningLevels: parseReasoningLevels(draft.reasoningLevels),
				defaultReasoningEffort: draft.defaultReasoningEffort,
			}).defaultEffort ?? "",
		urlSummarizerBaseUrl: draft.urlSummarizerBaseUrl.trim() || undefined,
		browserSearchBaseUrl: draft.browserSearchBaseUrl.trim() || undefined,
		activityHeartbeatMs: Math.max(100, Math.floor(draft.activityHeartbeatMs)),
		mcpServers: draft.mcpServers.map((server) => cloneServer(server)),
		toolPermissions: normalizeToolPermissions(draft.toolPermissions),
		toolIntentGuard: normalizeToolIntentGuard({
			enabled: draft.toolIntentGuardEnabled,
			preTurnPhrases: phrasesFromText(draft.toolIntentPreTurnPhrases),
			postTurnPhrases: phrasesFromText(draft.toolIntentPostTurnPhrases),
			preTurnNotice: draft.toolIntentPreTurnNotice,
			postTurnNotice: draft.toolIntentPostTurnNotice,
		}),

		autonomy: {
			generic: {
				enabled: draft.genericAutonomyEnabled,
				intervalMs: Math.max(1000, Math.floor(draft.genericAutonomyIntervalMs)),
				minIdleMs: Math.max(0, Math.floor(draft.genericAutonomyMinIdleMs)),
			},
			user: {
				enabled: draft.userAutonomyEnabled,
				intervalMs: Math.max(1000, Math.floor(draft.userAutonomyIntervalMs)),
				minIdleMs: Math.max(0, Math.floor(draft.userAutonomyMinIdleMs)),
			},
		},
		soulUpdate: { enabled: draft.soulUpdateEnabled },
		memoryStore: memoryStoreFromDraft(draft, source),
	}

	const preferences: UserPreferences = {
		defaultBreathingPreset: draft.defaultBreathingPreset,
		workspace: draft.workspace,
	}
	return {
		device,
		preferences,
		identity: {
			soul: composeSoul(draft.soulDefinition),
			soulDefinition: draft.soulDefinition,
			user: draft.user,
		},
	}
}

export function normalizeAutonomy(value: Settings["autonomy"]): AutonomySettings {
	return {
		generic: { ...DEFAULT_AUTONOMY.generic, ...(value?.generic ?? {}) },
		user: { ...DEFAULT_AUTONOMY.user, ...(value?.user ?? {}) },
	}
}

export function cloneServer(server: MCPServerConfig): MCPServerConfig {
	return {
		...server,
		args: server.args ? [...server.args] : undefined,
		env: server.env ? { ...server.env } : undefined,
		headers: server.headers ? { ...server.headers } : undefined,
	}
}

export function serverLabel(server: MCPServerConfig): string {
	if (server.transport === "http") return server.url ?? ""
	if (server.transport === "http-adapter") return `${server.url ?? ""} (/tools adapter)`
	return `${server.command ?? ""}${server.args?.length ? ` ${server.args.join(" ")}` : ""}`
}

export function parseHeaders(value: string): Record<string, string> | undefined {
	const headers: Record<string, string> = {}
	for (const line of value.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed) continue
		const index = trimmed.indexOf(":")
		if (index <= 0) continue
		headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
	}
	return Object.keys(headers).length ? headers : undefined
}

export function formatHeaders(value: Record<string, string> | undefined): string {
	return Object.entries(value ?? {})
		.map(([name, content]) => `${name}: ${content}`)
		.join("\n")
}

export function parseMcpArgs(value: string): string[] {
	return value
		.split(/\r?\n/)
		.map((argument) => argument.trim())
		.filter(Boolean)
}

export function humanMcpTitle(name: string): string {
	return name
		.trim()
		.replace(/[-_]+/g, " ")
		.replace(/\b\w/g, (character) => character.toLocaleUpperCase())
}

export function mcpServerTitle(server: MCPServerConfig): string {
	return firstNonEmpty(server.title) ?? humanMcpTitle(server.name)
}

export function groupTools(items: ToolCatalogItem[]): { category: string; tools: ToolCatalogItem[] }[] {
	const map = new Map<string, ToolCatalogItem[]>()
	for (const tool of items) {
		const category = tool.category || "Other"
		map.set(category, [...(map.get(category) ?? []), tool])
	}
	return [...map.entries()]
		.map(([category, group]) => ({
			category,
			tools: [...group].sort((a, b) => a.name.localeCompare(b.name)),
		}))
		.sort((a, b) => a.category.localeCompare(b.category))
}

export function mcpChildToolName(toolName: string, serverName: string): string {
	const prefix = `mcp__${serverName}__`
	return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
}

export function numeric(value: string | number, fallback: number): number {
	const next = Number(value)
	return Number.isFinite(next) ? next : fallback
}

export function autonomyMinutesFromMilliseconds(value: number): number {
	return value / MILLISECONDS_PER_MINUTE
}

export function autonomyMillisecondsFromMinutes(value: string | number, fallbackMs: number): number {
	if (typeof value === "string" && !value.trim()) return fallbackMs
	const minutes = Number(value)
	return Number.isFinite(minutes) ? minutes * MILLISECONDS_PER_MINUTE : fallbackMs
}

export function stableJson(value: unknown): string {
	return JSON.stringify(value)
}

export function errorMessage(error: unknown): string {
	if (error instanceof SyntaxError) return `Invalid JSON: ${error.message}`
	return error instanceof Error ? error.message : String(error)
}

export function isErrorNotice(value: string): boolean {
	return /\b(error|failed|invalid|required|must)\b/i.test(value)
}

export const initialTemplateRequest = JSON.stringify(
	{
		messages: [
			{ role: "system", content: "You are a helpful assistant." },
			{ role: "user", content: "Hello" },
		],
		add_generation_prompt: true,
		chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
	},
	null,
	2,
)

/** JSON objects have no field order; arrays (including compositions and sequences) do. */
export function settingsEqual(left: unknown, right: unknown): boolean {
	const ordered = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(ordered)
			: value !== null && typeof value === "object"
				? Object.fromEntries(
						Object.entries(value)
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
							.map(([key, item]) => [key, ordered(item)]),
					)
				: value
	return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right))
}
