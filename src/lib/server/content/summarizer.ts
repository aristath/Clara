export const CONTENT_SUMMARY_TIMEOUT_MS = 5 * 60 * 1000

export type ContentSummaryFormat = "markdown" | "text"

export interface ContentSummarySource {
	url?: string
	title?: string
}

export interface ContentSummaryInput {
	content: string
	format: ContentSummaryFormat
	source?: ContentSummarySource
}

export interface ContentSummarizer {
	id: string
	backend: string
	summarize(input: ContentSummaryInput, signal: AbortSignal): Promise<string>
}

export function normalizedContentSummaryTimeoutMs(value: number | undefined): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : CONTENT_SUMMARY_TIMEOUT_MS
	return Math.max(1, Math.min(CONTENT_SUMMARY_TIMEOUT_MS, Math.floor(raw)))
}

export async function summarizeContent(
	input: ContentSummaryInput,
	summarizer?: ContentSummarizer,
	timeoutMs = CONTENT_SUMMARY_TIMEOUT_MS,
	label = "Content summary",
): Promise<string> {
	if (!summarizer) return ""
	const summary = await withAbortRace(label, timeoutMs, (signal) => summarizer.summarize(input, signal))
	return summary.trim()
}

async function withAbortRace<T>(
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
