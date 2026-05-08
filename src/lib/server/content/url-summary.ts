import {
	CONTENT_SUMMARY_TIMEOUT_MS,
	normalizedContentSummaryTimeoutMs,
	summarizeContent,
	type ContentSummarizer,
} from "./summarizer.ts"

export const URL_CACHE_SUMMARY_TIMEOUT_MS = CONTENT_SUMMARY_TIMEOUT_MS

export interface UrlSummaryInput {
	url: string
	content: string
	title?: string
}

export function normalizedSummaryTimeoutMs(value: number | undefined): number {
	return normalizedContentSummaryTimeoutMs(value)
}

export async function summarizeUrlMarkdown(
	input: UrlSummaryInput,
	summarizer?: ContentSummarizer,
	timeoutMs = URL_CACHE_SUMMARY_TIMEOUT_MS,
): Promise<string> {
	return summarizeContent({
		content: input.content,
		format: "markdown",
		source: {
			url: input.url,
			title: input.title,
		},
	}, summarizer, timeoutMs, "URL summary")
}
