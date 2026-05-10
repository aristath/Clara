#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000

/**
 * @typedef {object} FetchAttempt
 * @property {string} method
 * @property {boolean} ok
 * @property {string} reason
 * @property {number=} statusCode
 * @property {string=} contentType
 * @property {string=} finalUrl
 * @property {number=} htmlBytes
 * @property {boolean=} truncated
 * @property {unknown=} metrics
 * @property {string=} error
 */

/**
 * @typedef {{
 *   ok: true;
 *   url: string;
 *   finalUrl: string;
 *   title: string;
 *   content: string;
 *   method: string;
 *   attempts: FetchAttempt[];
 * } | {
 *   ok: false;
 *   url: string;
 *   reason: string;
 *   attempts: FetchAttempt[];
 * }} FetchResult
 * @typedef {{
 *   url: string;
 *   summary: string;
 *   content: string;
 *   createdAt: number;
 *   lastAccessed: number;
 * }} UrlCacheEntry
 * @typedef {UrlCacheEntry & {
 *   cacheStatus: "hit" | "miss" | "refreshed";
 * }} ReadUrlResult
 * @typedef {{
 *   timeoutSeconds?: number;
 *   rawHtmlCapBytes?: number;
 * }} FetchMarkdownOptions
 * @typedef {{
 *   fetchUrlMarkdown: (url: string, options: FetchMarkdownOptions) => Promise<FetchResult>;
 *   readUrl: (url: string, options: {
 *     timeoutSeconds: number;
 *     rawHtmlCapBytes: number;
 *     summarizer: unknown;
 *     summaryFallbackSummarizer: unknown;
 *     fetchMarkdown: (url: string, options: FetchMarkdownOptions) => Promise<FetchResult>;
 *   }) => Promise<ReadUrlResult>;
 *   getUrlCacheEntry?: (url: string) => UrlCacheEntry | null;
 * }} UrlCacheModule
 * @typedef {{
 *   loadUrlCacheModule?: () => Promise<UrlCacheModule>;
 *   loadDefaultSummarizerModule?: () => Promise<{ getDefaultContentSummarizer: () => unknown }>;
 *   loadLlmSummarizerModule?: () => Promise<{ getDefaultLlmContentSummarizer: () => unknown }>;
 * }} FetchArticleContentDeps
 */

/** @returns {Promise<Record<string, unknown>>} */
async function readInputJson() {
	const inputIndex = process.argv.indexOf("--input")
	if (inputIndex >= 0) {
		const path = process.argv[inputIndex + 1]
		if (!path) throw new Error("--input requires a JSON file path")
		return JSON.parse(await readFile(path, "utf8"))
	}
	const chunks = []
	for await (const chunk of process.stdin) chunks.push(chunk)
	const raw = Buffer.concat(chunks).toString("utf8").trim()
	if (!raw) throw new Error("Expected JSON input on stdin")
	return JSON.parse(raw)
}

/** @param {unknown} value */
function optionalNumber(value) {
	const number = Number(value)
	return Number.isFinite(number) ? number : undefined
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function boundedNumber(value, fallback, min, max) {
	const raw = optionalNumber(value) ?? fallback
	return Math.max(min, Math.min(max, Math.floor(raw)))
}

/** @param {string} markdown */
function titleFromMarkdown(markdown) {
	return markdown.split(/\r?\n/, 20)
		.map((line) => line.match(/^#\s+(.+)$/)?.[1]?.trim() ?? "")
		.find(Boolean) || ""
}

/**
 * @param {FetchAttempt} attempt
 * @returns {Record<string, unknown>}
 */
function attemptSummary(attempt) {
	/** @type {Record<string, unknown>} */
	const base = {
		method: attempt.method,
		ok: attempt.ok,
		reason: attempt.reason,
		htmlBytes: attempt.htmlBytes ?? 0,
		truncated: Boolean(attempt.truncated),
	}
	if (attempt.statusCode) base.statusCode = attempt.statusCode
	if (attempt.contentType) base.contentType = attempt.contentType
	if (attempt.finalUrl) base.finalUrl = attempt.finalUrl
	if (attempt.metrics) base.metrics = attempt.metrics
	if (attempt.error) base.error = attempt.error
	return base
}

/** @returns {Promise<UrlCacheModule>} */
async function loadUrlCacheModule() {
	return import(pathToFileURL(join(APP_ROOT, "src/lib/server/content/url-cache.ts")).href)
}

/** @returns {Promise<{ getDefaultContentSummarizer: () => unknown }>} */
async function loadDefaultSummarizerModule() {
	return import(pathToFileURL(join(APP_ROOT, "src/lib/server/content/extractive-summarizer.ts")).href)
}

/** @returns {Promise<{ getDefaultLlmContentSummarizer: () => unknown }>} */
async function loadLlmSummarizerModule() {
	return import(pathToFileURL(join(APP_ROOT, "src/lib/server/content/llm-summarizer.ts")).href)
}

/**
 * @param {Record<string, unknown>} input
 * @param {FetchArticleContentDeps} deps
 */
export async function fetchArticleContent(input, deps = {}) {
	const url = String(input.url || "").trim()
	if (!/^https?:\/\//i.test(url)) throw new Error("input.url must be an absolute http(s) URL")

	const timeoutSeconds = boundedNumber(input.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 1, 120)
	const rawHtmlCapBytes = boundedNumber(input.rawHtmlCapBytes, DEFAULT_RAW_HTML_CAP_BYTES, 10_000, 10_000_000)

	const cacheModule = await (deps.loadUrlCacheModule ?? loadUrlCacheModule)()
	const summarizerModule = await (deps.loadDefaultSummarizerModule ?? loadDefaultSummarizerModule)()
	const fallbackSummarizerModule = await (deps.loadLlmSummarizerModule ?? loadLlmSummarizerModule)()
	/** @type {FetchResult[]} */
	const fetchResults = []
	/** @type {ReadUrlResult} */
	let result
	try {
		result = await cacheModule.readUrl(url, {
			timeoutSeconds,
			rawHtmlCapBytes,
			summarizer: summarizerModule.getDefaultContentSummarizer(),
			summaryFallbackSummarizer: fallbackSummarizerModule.getDefaultLlmContentSummarizer(),
			fetchMarkdown: async (targetUrl, options) => {
				const fetched = await cacheModule.fetchUrlMarkdown(targetUrl, options)
				fetchResults.push(fetched)
				return fetched
			},
		})
	} catch (err) {
		const cached = cacheModule.getUrlCacheEntry?.(url) ?? null
		const hasCachedContent = Boolean(cached?.content)
		return {
			ok: false,
			url,
			selectedTitle: input.title || "",
			reason: err instanceof Error ? err.message : String(err),
			cacheStatus: hasCachedContent ? "partial" : "error",
			summary: cached?.summary ?? "",
			contentChars: cached?.content.length ?? 0,
			attempts: fetchResults.at(-1)?.attempts.map((attempt) => attemptSummary(attempt)) ?? [],
		}
	}

	const latestFetch = fetchResults.at(-1)
	const fetched = latestFetch?.ok ? latestFetch : null
	const method = fetched?.method ?? "cache"
	const winningAttempt = fetched?.attempts.find((attempt) => attempt.method === fetched.method && attempt.ok)
	const payload = {
		ok: true,
		url: result.url,
		finalUrl: fetched?.finalUrl ?? result.url,
		selectedTitle: input.title || "",
		title: fetched?.title || titleFromMarkdown(result.content) || String(input.title || ""),
		method,
		cacheStatus: result.cacheStatus,
		summary: result.summary,
		contentChars: result.content.length,
		metrics: winningAttempt?.metrics,
		attempts: latestFetch?.attempts.map((attempt) => attemptSummary(attempt)) ?? [],
	}
	return payload
}

async function main() {
	console.log(JSON.stringify(await fetchArticleContent(await readInputJson())))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.stack || err.message : String(err))
		process.exit(1)
	})
}
