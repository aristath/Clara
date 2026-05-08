#!/usr/bin/env node
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000
const DEFAULT_MAX_MARKDOWN_CHARS = 40_000
const ASSISTANT_DIR = process.env.ASSISTANT_DIR || join(homedir(), ".assistant")
export const DEFAULT_ARTIFACT_ROOT = join(
	ASSISTANT_DIR,
	"artifacts",
	"url-cache",
)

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
 * @typedef {{ method: string; html: string }} HtmlCapture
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
 *   cacheStatus: "hit" | "miss" | "refreshed";
 * }} ReadUrlResult
 * @typedef {{
 *   timeoutSeconds?: number;
 *   rawHtmlCapBytes?: number;
 *   onHtml?: (capture: HtmlCapture) => Promise<void>;
 * }} FetchMarkdownOptions
 * @typedef {{
 *   fetchUrlMarkdown: (url: string, options: FetchMarkdownOptions) => Promise<FetchResult>;
 *   readUrl: (url: string, options: {
 *     timeoutSeconds: number;
 *     rawHtmlCapBytes: number;
 *     summarizer: unknown;
 *     fetchMarkdown: (url: string, options: FetchMarkdownOptions) => Promise<FetchResult>;
 *   }) => Promise<ReadUrlResult>;
 *   getUrlCacheEntry?: (url: string) => ReadUrlResult | null;
 * }} UrlCacheModule
 * @typedef {{
 *   loadUrlCacheModule?: () => Promise<UrlCacheModule>;
 *   loadDefaultSummarizerModule?: () => Promise<{ getDefaultContentSummarizer: () => unknown }>;
 * }} FetchArticleContentDeps
 */

/** @param {unknown} value */
function sha1(value) {
	return createHash("sha1").update(String(value)).digest("hex")
}

/** @param {unknown} value */
function slug(value) {
	return String(value || "item").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "item"
}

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

/** @param {{ artifactRoot?: unknown }} input */
export function resolveArtifactRoot(input) {
	return resolve(String(input.artifactRoot || DEFAULT_ARTIFACT_ROOT))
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
 * @param {Map<string, string>} rawHtmlPaths
 * @returns {Record<string, unknown>}
 */
function attemptSummary(attempt, rawHtmlPaths) {
	/** @type {Record<string, unknown>} */
	const base = {
		method: attempt.method,
		ok: attempt.ok,
		reason: attempt.reason,
		rawHtmlPath: rawHtmlPaths.get(attempt.method),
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

/**
 * @param {string} root
 * @param {Map<string, string>} rawHtmlPaths
 * @param {HtmlCapture} capture
 */
async function writeRawHtmlCapture(root, rawHtmlPaths, { method, html }) {
	const rawHtmlPath = join(root, `${method}.html`)
	rawHtmlPaths.set(method, rawHtmlPath)
	await writeFile(rawHtmlPath, html, "utf8")
}

/** @returns {Promise<UrlCacheModule>} */
async function loadUrlCacheModule() {
	return import(pathToFileURL(join(APP_ROOT, "src/lib/server/content/url-cache.ts")).href)
}

/** @returns {Promise<{ getDefaultContentSummarizer: () => unknown }>} */
async function loadDefaultSummarizerModule() {
	return import(pathToFileURL(join(APP_ROOT, "src/lib/server/content/extractive-summarizer.ts")).href)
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
	const maxMarkdownChars = boundedNumber(input.maxMarkdownChars, DEFAULT_MAX_MARKDOWN_CHARS, 1_000, 200_000)
	const artifactRoot = resolveArtifactRoot(input)
	const urlHash = sha1(url).slice(0, 16)
	const root = join(artifactRoot, slug(input.symbol), slug(input.angle), urlHash)
	await mkdir(root, { recursive: true })

	const cacheModule = await (deps.loadUrlCacheModule ?? loadUrlCacheModule)()
	const summarizerModule = await (deps.loadDefaultSummarizerModule ?? loadDefaultSummarizerModule)()
	/** @type {Map<string, string>} */
	const rawHtmlPaths = new Map()
	/** @type {FetchResult[]} */
	const fetchResults = []
	/** @type {ReadUrlResult} */
	let result
	try {
		result = await cacheModule.readUrl(url, {
			timeoutSeconds,
			rawHtmlCapBytes,
			summarizer: summarizerModule.getDefaultContentSummarizer(),
			fetchMarkdown: async (targetUrl, options) => {
				const fetched = await cacheModule.fetchUrlMarkdown(targetUrl, {
					...options,
					onHtml: (capture) => writeRawHtmlCapture(root, rawHtmlPaths, capture),
				})
				fetchResults.push(fetched)
				return fetched
			},
		})
	} catch (err) {
		const cached = cacheModule.getUrlCacheEntry?.(url) ?? null
		const hasCachedContent = Boolean(cached?.content)
		const resultPath = join(root, "result.json")
		const markdown = hasCachedContent && cached
			? cached.content.length > maxMarkdownChars
				? cached.content.slice(0, maxMarkdownChars).trimEnd()
				: cached.content
			: ""
		const markdownPath = hasCachedContent ? join(root, "article.md") : undefined
		const payload = {
			ok: false,
			url,
			selectedTitle: input.title || "",
			urlHash,
			resultPath,
			reason: err instanceof Error ? err.message : String(err),
			cacheStatus: hasCachedContent ? "partial" : "error",
			summary: cached?.summary ?? "",
			markdownPath,
			markdownChars: cached?.content.length ?? 0,
			markdownTruncated: hasCachedContent && cached ? markdown.length < cached.content.length : false,
			attempts: fetchResults.at(-1)?.attempts.map((attempt) => attemptSummary(attempt, rawHtmlPaths)) ?? [],
		}
		await writeFile(join(root, "input.json"), JSON.stringify(input, null, 2), "utf8")
		if (markdownPath && cached?.content) await writeFile(markdownPath, cached.content, "utf8")
		await writeFile(resultPath, JSON.stringify(payload, null, 2), "utf8")
		return { ...payload, markdown }
	}

	await writeFile(join(root, "input.json"), JSON.stringify(input, null, 2), "utf8")

	const markdownPath = join(root, "article.md")
	const resultPath = join(root, "result.json")
	const markdown = result.content.length > maxMarkdownChars
		? result.content.slice(0, maxMarkdownChars).trimEnd()
		: result.content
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
		urlHash,
		markdownPath,
		resultPath,
		rawHtmlPath: fetched ? rawHtmlPaths.get(fetched.method) : undefined,
		markdownChars: result.content.length,
		markdownTruncated: markdown.length < result.content.length,
		metrics: winningAttempt?.metrics,
		attempts: latestFetch?.attempts.map((attempt) => attemptSummary(attempt, rawHtmlPaths)) ?? [],
	}
	await writeFile(markdownPath, result.content, "utf8")
	await writeFile(resultPath, JSON.stringify(payload, null, 2), "utf8")
	return { ...payload, markdown }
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
