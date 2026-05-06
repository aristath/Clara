#!/usr/bin/env node
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000
const DEFAULT_MAX_MARKDOWN_CHARS = 40_000
export const DEFAULT_ARTIFACT_ROOT = "scratchpad/pipelines/securities-fetch-article-content"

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

async function main() {
	const input = await readInputJson()
	const url = String(input.url || "").trim()
	if (!/^https?:\/\//i.test(url)) throw new Error("input.url must be an absolute http(s) URL")

	const timeoutSeconds = Math.max(1, Math.min(120, Number(input.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS)))
	const rawHtmlCapBytes = Math.max(10_000, Math.min(10_000_000, Number(input.rawHtmlCapBytes || DEFAULT_RAW_HTML_CAP_BYTES)))
	const maxMarkdownChars = Math.max(1_000, Math.min(200_000, Number(input.maxMarkdownChars || DEFAULT_MAX_MARKDOWN_CHARS)))
	const artifactRoot = resolveArtifactRoot(input)
	const urlHash = sha1(url).slice(0, 16)
	const root = join(artifactRoot, slug(input.symbol), slug(input.angle), urlHash)
	await mkdir(root, { recursive: true })

	/** @type {{ fetchUrlMarkdown: (url: string, options: { timeoutSeconds: number; rawHtmlCapBytes: number; onHtml: (capture: HtmlCapture) => Promise<void> }) => Promise<FetchResult> }} */
	const markdownModule = await import(pathToFileURL(join(APP_ROOT, "src/lib/server/url-markdown.ts")).href)
	/** @type {Map<string, string>} */
	const rawHtmlPaths = new Map()
	const result = await markdownModule.fetchUrlMarkdown(url, {
		timeoutSeconds,
		rawHtmlCapBytes,
		onHtml: (capture) => writeRawHtmlCapture(root, rawHtmlPaths, capture),
	})

	await writeFile(join(root, "input.json"), JSON.stringify(input, null, 2), "utf8")

	if (result.ok) {
		const markdownPath = join(root, "article.md")
		const resultPath = join(root, "result.json")
		const markdown = result.content.length > maxMarkdownChars
			? result.content.slice(0, maxMarkdownChars).trimEnd()
			: result.content
		const winningAttempt = result.attempts.find((attempt) => attempt.method === result.method && attempt.ok)
		const payload = {
			ok: true,
			url,
			finalUrl: result.finalUrl,
			selectedTitle: input.title || "",
			title: result.title,
			method: result.method,
			urlHash,
			markdownPath,
			resultPath,
			rawHtmlPath: rawHtmlPaths.get(result.method),
			markdownChars: result.content.length,
			markdownTruncated: markdown.length < result.content.length,
			metrics: winningAttempt?.metrics,
			attempts: result.attempts.map((attempt) => attemptSummary(attempt, rawHtmlPaths)),
		}
		await writeFile(markdownPath, result.content, "utf8")
		await writeFile(resultPath, JSON.stringify(payload, null, 2), "utf8")
		console.log(JSON.stringify({ ...payload, markdown }))
		return
	}

	const resultPath = join(root, "result.json")
	const payload = {
		ok: false,
		url,
		selectedTitle: input.title || "",
		urlHash,
		resultPath,
		reason: result.reason,
		attempts: result.attempts.map((attempt) => attemptSummary(attempt, rawHtmlPaths)),
	}
	await writeFile(resultPath, JSON.stringify(payload, null, 2), "utf8")
	console.log(JSON.stringify({ ...payload, markdown: "" }))
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.stack || err.message : String(err))
		process.exit(1)
	})
}
