export const URL_CACHE_SUMMARY_TIMEOUT_MS = 5 * 60 * 1000

export interface UrlSummaryInput {
	url: string
	content: string
	title?: string
}

export type UrlMarkdownSummarizer = (input: UrlSummaryInput, signal: AbortSignal) => Promise<string>

export function normalizedSummaryTimeoutMs(value: number | undefined): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : URL_CACHE_SUMMARY_TIMEOUT_MS
	return Math.max(1, Math.min(URL_CACHE_SUMMARY_TIMEOUT_MS, Math.floor(raw)))
}

export async function summarizeUrlMarkdown(
	input: UrlSummaryInput,
	summarizer?: UrlMarkdownSummarizer,
	timeoutMs = URL_CACHE_SUMMARY_TIMEOUT_MS,
): Promise<string> {
	if (!summarizer) return ""
	return normalizeSummary(await withTimeout("URL summary", timeoutMs, async (signal) => {
		return summarizer(input, signal)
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
	return summary.trim()
}
