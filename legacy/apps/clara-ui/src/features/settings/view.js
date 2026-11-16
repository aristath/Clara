import defaults from "../../../../../packages/settings/defaults.json" with { type: "json" }
import {
	firstNonEmpty,
	phrasesFromText,
	phrasesToText,
	parseReasoningLevels,
	reasoningOptions,
	coreSoul,
	composeSoul,
} from "../../browser/index.js"
import { memorySettingsDraft } from "../memory/settings.js"
const MILLISECONDS_PER_MINUTE = 60_000
/** @param {import("../../browser/index.js").Settings} settings
 * @param {import("../../browser/index.js").Identity} identity */
export function draftFromSettings(settings, identity) {
	settings = { ...structuredClone(defaults), ...settings }
	const autonomy = settings.autonomy
	const toolIntentGuard = settings.toolIntentGuard
	return {
		llmBaseUrl: settings.llmBaseUrl ?? "",
		llmApiKey: settings.llmApiKey ?? "",
		defaultModel: settings.defaultModel ?? "",
		innerVoiceModel: settings.innerVoiceModel ?? "subconcious",
		chatCompaction: structuredClone(settings.chatCompaction),
		presenceContextMessages: settings.presenceContextMessages,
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
		activityHeartbeatMs: settings.activityHeartbeatMs,
		contextSize: settings.contextSize ?? 0,
		recentHistoryPercent: settings.recentHistoryPercent ?? 2.5,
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
		toolPermissions: structuredClone(settings.toolPermissions),
		toolIntentGuardEnabled: toolIntentGuard.enabled,
		toolIntentPreTurnPhrases: phrasesToText(toolIntentGuard.preTurnPhrases),
		toolIntentPostTurnPhrases: phrasesToText(toolIntentGuard.postTurnPhrases),
	}
}
export function payloadFromDraft(draft) {
	const device = {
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
		contextSize: draft.contextSize,
		recentHistoryPercent: draft.recentHistoryPercent,
		memoryContext: { enabled: draft.memoryContextEnabled },
		songyaBaseUrl: draft.songyaBaseUrl.trim() || undefined,
		innerVoiceModel: draft.innerVoiceModel.trim() || "subconcious",
		chatCompaction: draft.chatCompaction,
		presenceContextMessages: draft.presenceContextMessages,
		reasoningLevels: parseReasoningLevels(draft.reasoningLevels),
		defaultReasoningEffort: draft.defaultReasoningEffort,
		urlSummarizerBaseUrl: draft.urlSummarizerBaseUrl.trim() || undefined,
		browserSearchBaseUrl: draft.browserSearchBaseUrl.trim() || undefined,
		activityHeartbeatMs: draft.activityHeartbeatMs,
		mcpServers: draft.mcpServers.map((server) => cloneServer(server)),
		toolPermissions: structuredClone(draft.toolPermissions),
		toolIntentGuard: {
			enabled: draft.toolIntentGuardEnabled,
			preTurnPhrases: phrasesFromText(draft.toolIntentPreTurnPhrases),
			postTurnPhrases: phrasesFromText(draft.toolIntentPostTurnPhrases),
		},
		autonomy: {
			generic: {
				enabled: draft.genericAutonomyEnabled,
				intervalMs: draft.genericAutonomyIntervalMs,
				minIdleMs: draft.genericAutonomyMinIdleMs,
			},
			user: {
				enabled: draft.userAutonomyEnabled,
				intervalMs: draft.userAutonomyIntervalMs,
				minIdleMs: draft.userAutonomyMinIdleMs,
			},
		},
		soulUpdate: { enabled: draft.soulUpdateEnabled },
	}
	const preferences = {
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
export function cloneServer(server) {
	return {
		...server,
		args: server.args ? [...server.args] : undefined,
		env: server.env ? { ...server.env } : undefined,
		headers: server.headers ? { ...server.headers } : undefined,
	}
}
export function serverLabel(server) {
	if (server.transport === "http") return server.url ?? ""
	if (server.transport === "http-adapter") return `${server.url ?? ""} (/tools adapter)`
	return `${server.command ?? ""}${server.args?.length ? ` ${server.args.join(" ")}` : ""}`
}
export function parseHeaders(value) {
	const headers = {}
	for (const line of value.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed) continue
		const index = trimmed.indexOf(":")
		if (index <= 0) continue
		headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
	}
	return Object.keys(headers).length ? headers : undefined
}
export function formatHeaders(value) {
	return Object.entries(value ?? {})
		.map(([name, content]) => `${name}: ${content}`)
		.join("\n")
}
export function parseMcpArgs(value) {
	return value
		.split(/\r?\n/)
		.map((argument) => argument.trim())
		.filter(Boolean)
}
export function humanMcpTitle(name) {
	return name
		.trim()
		.replace(/[-_]+/g, " ")
		.replace(/\b\w/g, (character) => character.toLocaleUpperCase())
}
export function mcpServerTitle(server) {
	return firstNonEmpty(server.title) ?? humanMcpTitle(server.name)
}
export function groupTools(items) {
	const map = new Map()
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
export function mcpChildToolName(toolName, serverName) {
	const prefix = `mcp__${serverName}__`
	return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
}
export function numeric(value, fallback) {
	const next = Number(value)
	return Number.isFinite(next) ? next : fallback
}
export function autonomyMinutesFromMilliseconds(value) {
	return value / MILLISECONDS_PER_MINUTE
}
export function autonomyMillisecondsFromMinutes(value, fallbackMs) {
	if (typeof value === "string" && !value.trim()) return fallbackMs
	const minutes = Number(value)
	return Number.isFinite(minutes) ? minutes * MILLISECONDS_PER_MINUTE : fallbackMs
}
export function stableJson(value) {
	return JSON.stringify(value)
}
export function errorMessage(error) {
	if (error instanceof SyntaxError) return `Invalid JSON: ${error.message}`
	return error instanceof Error ? error.message : String(error)
}
export function isErrorNotice(value) {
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
export function settingsEqual(left, right) {
	const ordered = (value) =>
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
