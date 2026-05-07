import { createLLMClient } from "../integrations/llm.ts"
import { loadSettings } from "../core/settings.ts"

export const URL_CACHE_SUMMARY_TIMEOUT_MS = 5 * 60 * 1000

const DEFAULT_SUMMARY_INPUT_CHARS = 24_000

export interface UrlSummaryInput {
	url: string
	content: string
	title?: string
}

export type UrlMarkdownSummarizer = (input: UrlSummaryInput) => Promise<string>

export function normalizedSummaryTimeoutMs(value: number | undefined): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : URL_CACHE_SUMMARY_TIMEOUT_MS
	return Math.max(1, Math.min(URL_CACHE_SUMMARY_TIMEOUT_MS, Math.floor(raw)))
}

export async function summarizeUrlMarkdown(
	input: UrlSummaryInput,
	summarizer?: UrlMarkdownSummarizer,
	timeoutMs = URL_CACHE_SUMMARY_TIMEOUT_MS,
): Promise<string> {
	return normalizeSummary(await withTimeout("URL summary", timeoutMs, async (signal) => {
		if (summarizer) return summarizer(input)
		const settings = await loadSettings()
		const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
		const source = input.content.length > DEFAULT_SUMMARY_INPUT_CHARS
			? `${input.content.slice(0, DEFAULT_SUMMARY_INPUT_CHARS)}\n\n[content truncated for summary generation]`
			: input.content
		const result = await client.chat.completions.create({
			model: settings.defaultModel,
			messages: [
				{
					role: "system",
					content: "You summarize fetched URL content for a reusable global cache. Return concise markdown only. Do not invent facts.",
				},
				{
					role: "user",
					content: [
						`URL: ${input.url}`,
						input.title ? `Title: ${input.title}` : "",
						"Summarize the content below as markdown for future tasks and chats.",
						"Include the main topic, key facts, named entities, dates, numbers, and why the page may be useful. If the content is weak, say so briefly.",
						"",
						source,
					].filter(Boolean).join("\n"),
				},
			],
			temperature: 0,
		}, { signal })
		return result.choices[0]?.message?.content ?? ""
	}))
}

async function withTimeout<T>(
	label: string,
	timeoutMs: number,
	operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const ms = Math.max(1, Math.floor(timeoutMs))
	const controller = new AbortController()
	let timer: ReturnType<typeof setTimeout> | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const err = new Error(`${label} timed out after ${Math.ceil(ms / 1000)}s`)
			controller.abort(err)
			reject(err)
		}, ms)
	})
	try {
		return await Promise.race([operation(controller.signal), timeout])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

function normalizeSummary(summary: string): string {
	return summary.trim() || "_No useful summary could be produced._"
}
