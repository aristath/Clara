import { firstNonEmpty } from "@clara/shared"
import { DEFAULT_URL_SUMMARIZER_BASE_URL } from "$lib/types/settings"

export { DEFAULT_URL_SUMMARIZER_BASE_URL }

export interface UrlSummarizerSettings {
	urlSummarizerBaseUrl?: string | null
}

export interface ReadArticleInput {
	url: string
	refresh?: boolean
	includeContent?: boolean
}

export interface ArticleAttempt {
	method: string
	ok: boolean
	reason: string
	error?: string
}

export interface ArticleReadResult {
	ok: boolean
	url: string
	finalUrl: string
	title: string
	summary: string
	content: string
	contentChars: number
	summaryChars: number
	cacheStatus: "hit" | "miss" | "refreshed"
	status: string
	method: string
	error?: string
	attempts: ArticleAttempt[]
}

type FetchLike = typeof fetch

export function normalizeUrlSummarizerBaseUrl(settings?: UrlSummarizerSettings): string {
	const raw = firstNonEmpty(settings?.urlSummarizerBaseUrl) ?? DEFAULT_URL_SUMMARIZER_BASE_URL
	const parsed = new URL(raw)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("urlSummarizerBaseUrl must be an http(s) URL")
	}
	return parsed.toString().replace(/\/$/, "")
}

export async function readArticle(
	settings: UrlSummarizerSettings,
	input: ReadArticleInput,
	fetchImpl: FetchLike = fetch,
): Promise<ArticleReadResult> {
	const baseUrl = normalizeUrlSummarizerBaseUrl(settings)
	const response = await fetchImpl(`${baseUrl}/v1/articles/read`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			url: input.url,
			refresh: input.refresh === true,
			includeContent: input.includeContent === true,
		}),
	})

	if (!response.ok) {
		const body = await response.text().catch(() => "")
		throw new Error(`URL summarizer returned HTTP ${response.status}${body ? `: ${body}` : ""}`)
	}

	const payload: unknown = await response.json()
	const result = articleResultFrom(payload)
	if (!result.ok) {
		throw new Error(
			firstNonEmpty(result.error) ?? `URL summarizer could not read ${result.url || input.url}: ${result.status}`,
		)
	}
	return result
}

function articleResultFrom(value: unknown): ArticleReadResult {
	if (!isRecord(value)) throw new Error("URL summarizer returned a non-object response")
	const result: ArticleReadResult = {
		ok: value.ok === true,
		url: stringField(value, "url"),
		finalUrl: stringField(value, "finalUrl"),
		title: stringField(value, "title"),
		summary: stringField(value, "summary"),
		content: typeof value.content === "string" ? value.content : "",
		contentChars: numberField(value, "contentChars"),
		summaryChars: numberField(value, "summaryChars"),
		cacheStatus: cacheStatusField(value.cacheStatus),
		status: stringField(value, "status"),
		method: stringField(value, "method"),
		error: typeof value.error === "string" ? value.error : undefined,
		attempts: attemptsFrom(value.attempts),
	}
	return result
}

function attemptsFrom(value: unknown): ArticleAttempt[] {
	if (!Array.isArray(value)) return []
	return value.filter(isRecord).map((item) => ({
		method: stringField(item, "method"),
		ok: item.ok === true,
		reason: stringField(item, "reason"),
		error: typeof item.error === "string" ? item.error : undefined,
	}))
}

function stringField(value: Record<string, unknown>, field: string): string {
	const raw = value[field]
	return typeof raw === "string" ? raw : ""
}

function numberField(value: Record<string, unknown>, field: string): number {
	const raw = value[field]
	return typeof raw === "number" && Number.isFinite(raw) ? raw : 0
}

function cacheStatusField(value: unknown): ArticleReadResult["cacheStatus"] {
	return value === "hit" || value === "refreshed" ? value : "miss"
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
