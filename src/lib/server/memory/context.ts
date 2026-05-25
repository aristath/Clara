import type OpenAI from "openai"
import type { Settings } from "$lib/types/settings"
import { messageParamText, stripToolAnnotations } from "../chat/messages"
import { llmString } from "../llm/strings"
import { createMemoryStore } from "./factory"
import type { MemorySearchMatch } from "./store"

const DEFAULT_LIMIT = 5
const DEFAULT_MIN_SCORE = 0.35
const DEFAULT_MAX_CHARS = 1600
const DEFAULT_TIMEOUT_MS = 1800
const MAX_TIMEOUT_MS = 10_000
const MIN_QUERY_CHARS = 24

interface MemoryContextOptions {
	queryRecords?: (query: string, opts: { limit: number; timeoutMs: number }) => Promise<MemorySearchMatch[]>
}

export async function buildMemoryContext(
	settings: Settings,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	options: MemoryContextOptions = {},
): Promise<string | null> {
	const config = normalizeMemoryContextConfig(settings)
	if (!config.enabled) return null

	const query = buildMemoryQuery(messages)
	if (query.length < MIN_QUERY_CHARS) return null

	try {
		const records = await (options.queryRecords ?? ((text, opts) => createMemoryStore(settings).search(text, opts)))(query, {
			limit: config.limit,
			timeoutMs: config.timeoutMs,
		})
		return formatMemoryContext(records, config.minScore, config.maxChars, config.limit)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		console.warn(`memory context lookup skipped: ${message}`)
		return null
	}
}

export function buildMemoryQuery(messages: OpenAI.Chat.ChatCompletionMessageParam[]): string {
	const userLines = messages
		.filter((message) => message.role === "user")
		.slice(-4)
		.map((message) => cleanText(messageParamText(message)))
		.filter(Boolean)

	const lines = userLines.length > 0
		? userLines
		: messages.slice(-4).map((message) => cleanText(messageParamText(message))).filter(Boolean)

	return truncate(lines.join("\n"), 1200)
}

export function formatMemoryContext(records: MemorySearchMatch[], minScore = DEFAULT_MIN_SCORE, maxChars = DEFAULT_MAX_CHARS, limit = DEFAULT_LIMIT): string | null {
	const seen = new Set<string>()
	const selected = records
		.filter((record) => {
			const relevance = typeof record.relevance === "number" ? record.relevance : null
			if (relevance === null || relevance < minScore) return false
			const content = cleanText(record.content)
			if (!content || seen.has(content)) return false
			seen.add(content)
			return true
		})
		.slice(0, clampInt(limit, 1, 12))

	if (!selected.length) return null

	const lines: string[] = [
		llmString("memory.relevant.heading"),
		llmString("memory.relevant.instructions"),
		"",
	]
	let used = lines.join("\n").length
	for (const record of selected) {
		const line = formatMemoryLine(record)
		if (used + line.length + 1 > maxChars) break
		lines.push(line)
		used += line.length + 1
	}
	return lines.length > 3 ? lines.join("\n") : null
}

function formatMemoryLine(record: MemorySearchMatch): string {
	const relevance = typeof record.relevance === "number"
		? llmString("memory.relevant.relevance_label", { relevance: record.relevance.toFixed(3) })
		: ""
	const label = memoryContextLabel(record)
	const prefix = label ? ` [${label}]` : ""
	return llmString("memory.relevant.line", {
		memory_id: record.id,
		relevance,
		label: prefix,
		content: cleanText(record.content),
	})
}

function memoryContextLabel(record: MemorySearchMatch): string | null {
	const metadata = recordMetadata(record)
	if (metadata.memory_scope !== "working") return null
	const parts = [llmString("memory.time_relevant.label")]
	const eventAtLocal = typeof metadata.event_at_local === "string" ? metadata.event_at_local.trim() : ""
	if (eventAtLocal) parts.push(llmString("memory.time_relevant.event_label", { event_at: eventAtLocal }))
	return parts.join("; ")
}

function recordMetadata(record: MemorySearchMatch): Record<string, unknown> {
	return isRecord(record.metadata) ? record.metadata : {}
}

function normalizeMemoryContextConfig(settings: Settings): { enabled: boolean; limit: number; minScore: number; maxChars: number; timeoutMs: number } {
	const raw = settings.memoryContext ?? {}
	return {
		enabled: raw.enabled !== false,
		limit: clampInt(raw.limit ?? DEFAULT_LIMIT, 1, 12),
		minScore: clampNumber(raw.minScore ?? DEFAULT_MIN_SCORE, -10, 10),
		maxChars: clampInt(raw.maxChars ?? DEFAULT_MAX_CHARS, 400, 6000),
		timeoutMs: clampInt(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100, MAX_TIMEOUT_MS),
	}
}

function cleanText(text: string): string {
	return stripToolAnnotations(text)
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<think>[\s\S]*/gi, "")
		.replace(/\s+/g, " ")
		.trim()
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trim()}...`
}

function clampInt(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, Math.floor(value)))
}

function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
