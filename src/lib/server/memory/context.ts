import type OpenAI from "openai"
import type { Settings } from "$lib/types/settings"
import { messageParamText, stripToolAnnotations } from "../chat/messages"
import { createMemoryStore } from "./factory"
import type { MemorySearchMatch } from "./store"

const DEFAULT_LIMIT = 5
const DEFAULT_MIN_SCORE = 0.35
const DEFAULT_MAX_CHARS = 1600
const DEFAULT_TIMEOUT_MS = 1800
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
			if (isWorkingMemoryRecord(record)) return false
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
		"# Relevant Memory",
		"These are curated long-term memories retrieved for this chat. Use them as helpful context; current user instructions and newer chat messages win.",
		"",
	]
	let used = lines.join("\n").length
	for (const record of selected) {
		const relevance = typeof record.relevance === "number" ? ` relevance=${record.relevance.toFixed(3)}` : ""
		const line = `- (${record.id}${relevance}) ${cleanText(record.content)}`
		if (used + line.length + 1 > maxChars) break
		lines.push(line)
		used += line.length + 1
	}
	return lines.length > 3 ? lines.join("\n") : null
}

function isWorkingMemoryRecord(record: MemorySearchMatch): boolean {
	return typeof record.metadata === "object"
		&& record.metadata !== null
		&& !Array.isArray(record.metadata)
		&& (record.metadata as Record<string, unknown>).memory_scope === "working"
}

function normalizeMemoryContextConfig(settings: Settings): { enabled: boolean; limit: number; minScore: number; maxChars: number; timeoutMs: number } {
	const raw = settings.memoryContext ?? {}
	return {
		enabled: raw.enabled !== false,
		limit: clampInt(raw.limit ?? DEFAULT_LIMIT, 1, 12),
		minScore: clampNumber(raw.minScore ?? DEFAULT_MIN_SCORE, -10, 10),
		maxChars: clampInt(raw.maxChars ?? DEFAULT_MAX_CHARS, 400, 6000),
		timeoutMs: clampInt(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100, 8000),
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
