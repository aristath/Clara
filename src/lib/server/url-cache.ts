import { access } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { Database as DatabaseType } from "better-sqlite3"
import { createLLMClient } from "./llm"
import { loadSettings } from "./settings"
import { getAppHandle } from "./app-db"
import { extractArticleMarkdownResult, type ArticleMarkdownMetrics } from "./article-markdown"

const execFileAsync = promisify(execFile)

export const URL_CACHE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
export const URL_CACHE_MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000
const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000
const DEFAULT_SUMMARY_INPUT_CHARS = 24_000

export interface UrlCacheEntry {
	url: string
	summary: string
	content: string
	createdAt: number
	lastAccessed: number
}

export interface UrlCacheResult extends UrlCacheEntry {
	cacheStatus: "hit" | "miss" | "refreshed" | "refreshed-summary"
}

interface UrlCacheRow {
	url: string
	summary: string
	content: string
	created_at: number
	last_accessed: number
}

interface RawHtmlResult {
	html: string
	truncated: boolean
	statusCode: number
	contentType: string
	finalUrl: string
	ok: boolean
}

interface FetchAttempt {
	method: "http" | "obscura"
	ok: boolean
	reason: string
	statusCode?: number
	contentType?: string
	finalUrl?: string
	htmlBytes?: number
	truncated?: boolean
	metrics?: ArticleMarkdownMetrics
	error?: string
}

export type UrlMarkdownFetchResult =
	| {
		ok: true
		url: string
		finalUrl: string
		title: string
		content: string
		method: "http" | "obscura"
		attempts: FetchAttempt[]
	}
	| {
		ok: false
		url: string
		reason: string
		attempts: FetchAttempt[]
	}

export interface ReadUrlOptions {
	db?: DatabaseType
	now?: number
	refresh?: boolean
	timeoutSeconds?: number
	rawHtmlCapBytes?: number
	fetchMarkdown?: (url: string, options: { timeoutSeconds: number; rawHtmlCapBytes: number }) => Promise<UrlMarkdownFetchResult>
	summarizeMarkdown?: (input: { url: string; content: string; title?: string }) => Promise<string>
}

function mapRow(row: UrlCacheRow): UrlCacheEntry {
	return {
		url: row.url,
		summary: row.summary,
		content: row.content,
		createdAt: row.created_at,
		lastAccessed: row.last_accessed,
	}
}

export function normalizeCacheUrl(value: string): string {
	const raw = value.trim()
	if (!raw) throw new Error("url is required")
	const parsed = new URL(raw)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("url must be http(s)")
	parsed.hash = ""
	return parsed.toString()
}

export function pruneUrlCache(db: DatabaseType = getAppHandle().db, now = Date.now()): number {
	const result = db.prepare(`
		DELETE FROM url_cache
		WHERE created_at < ? OR last_accessed < ?
	`).run(now - URL_CACHE_MAX_AGE_MS, now - URL_CACHE_MAX_IDLE_MS)
	return Number(result.changes ?? 0)
}

export function getUrlCacheEntry(url: string, db: DatabaseType = getAppHandle().db): UrlCacheEntry | null {
	const normalized = normalizeCacheUrl(url)
	const row = db.prepare(`SELECT * FROM url_cache WHERE url = ?`).get(normalized) as UrlCacheRow | undefined
	return row ? mapRow(row) : null
}

function touchUrlCacheEntry(url: string, now: number, db: DatabaseType): UrlCacheEntry | null {
	db.prepare(`UPDATE url_cache SET last_accessed = ? WHERE url = ?`).run(now, url)
	const row = db.prepare(`SELECT * FROM url_cache WHERE url = ?`).get(url) as UrlCacheRow | undefined
	return row ? mapRow(row) : null
}

function upsertUrlCacheEntry(entry: UrlCacheEntry, db: DatabaseType): UrlCacheEntry {
	db.prepare(`
		INSERT INTO url_cache (url, summary, content, created_at, last_accessed)
		VALUES (@url, @summary, @content, @createdAt, @lastAccessed)
		ON CONFLICT(url) DO UPDATE SET
			summary = excluded.summary,
			content = excluded.content,
			created_at = excluded.created_at,
			last_accessed = excluded.last_accessed
	`).run(entry)
	const stored = getUrlCacheEntry(entry.url, db)
	if (!stored) throw new Error(`Could not store URL cache entry for ${entry.url}`)
	return stored
}

export async function readUrl(inputUrl: string, options: ReadUrlOptions = {}): Promise<UrlCacheResult> {
	const db = options.db ?? getAppHandle().db
	const now = options.now ?? Date.now()
	const url = normalizeCacheUrl(inputUrl)
	pruneUrlCache(db, now)

	if (!options.refresh) {
		const cached = touchUrlCacheEntry(url, now, db)
		if (cached?.content && cached.summary) return { ...cached, cacheStatus: "hit" }
		if (cached?.content) {
			const summary = await summarizeUrlMarkdown({ url, content: cached.content }, options.summarizeMarkdown)
			const stored = upsertUrlCacheEntry({ ...cached, summary, lastAccessed: now }, db)
			return { ...stored, cacheStatus: "refreshed-summary" }
		}
	}

	const fetched = await (options.fetchMarkdown ?? fetchUrlMarkdown)(url, {
		timeoutSeconds: options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
		rawHtmlCapBytes: options.rawHtmlCapBytes ?? DEFAULT_RAW_HTML_CAP_BYTES,
	})
	if (!fetched.ok) throw new Error(`Could not read URL "${url}": ${fetched.reason}`)

	const fetchedEntry = upsertUrlCacheEntry({
		url,
		summary: "",
		content: fetched.content,
		createdAt: now,
		lastAccessed: now,
	}, db)
	const summary = await summarizeUrlMarkdown({
		url,
		content: fetched.content,
		title: fetched.title,
	}, options.summarizeMarkdown)
	const stored = upsertUrlCacheEntry({ ...fetchedEntry, summary, lastAccessed: now }, db)
	return { ...stored, cacheStatus: options.refresh ? "refreshed" : "miss" }
}

async function summarizeUrlMarkdown(
	input: { url: string; content: string; title?: string },
	summarizer?: ReadUrlOptions["summarizeMarkdown"],
): Promise<string> {
	if (summarizer) return normalizeSummary(await summarizer(input))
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
					"Summarize the content below as markdown for future workflows and chats.",
					"Include the main topic, key facts, named entities, dates, numbers, and why the page may be useful. If the content is weak, say so briefly.",
					"",
					source,
				].filter(Boolean).join("\n"),
			},
		],
		temperature: 0,
	})
	return normalizeSummary(result.choices[0]?.message?.content ?? "")
}

function normalizeSummary(summary: string): string {
	return summary.trim() || "_No useful summary could be produced._"
}

async function readResponseText(response: Response, capBytes: number): Promise<{ text: string; truncated: boolean }> {
	const reader = response.body?.getReader()
	if (!reader) return { text: await response.text(), truncated: false }

	const chunks: Buffer[] = []
	let total = 0
	let truncated = false
	while (true) {
		const { done, value } = await reader.read()
		if (done) break
		const chunk = Buffer.from(value)
		const remaining = capBytes - total
		if (remaining <= 0) {
			truncated = true
			await reader.cancel()
			break
		}
		if (chunk.length > remaining) {
			chunks.push(chunk.subarray(0, remaining))
			total += remaining
			truncated = true
			await reader.cancel()
			break
		}
		chunks.push(chunk)
		total += chunk.length
	}
	return { text: Buffer.concat(chunks).toString("utf8"), truncated }
}

async function fetchHtml(url: string, timeoutSeconds: number, capBytes: number): Promise<RawHtmlResult> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000)
	try {
		const response = await fetch(url, {
			headers: {
				"User-Agent": "Mozilla/5.0 (compatible; assistant-url-cache/1.0)",
				Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
			},
			redirect: "follow",
			signal: controller.signal,
		})
		const body = await readResponseText(response, capBytes)
		return {
			html: body.text,
			truncated: body.truncated,
			statusCode: response.status,
			contentType: response.headers.get("content-type") || "",
			finalUrl: response.url || url,
			ok: response.ok,
		}
	} finally {
		clearTimeout(timer)
	}
}

async function findObscuraBinary(): Promise<string | null> {
	const candidates = [
		process.env.OBSCURA_BIN,
		join(homedir(), ".assistant", "bin", "obscura"),
		"obscura",
	].filter(Boolean) as string[]

	for (const candidate of candidates) {
		if (!candidate.includes("/")) return candidate
		try {
			await access(candidate, fsConstants.X_OK)
			return candidate
		} catch {
			// Try the next candidate.
		}
	}
	return null
}

async function fetchHtmlWithObscura(url: string, timeoutSeconds: number, capBytes: number): Promise<RawHtmlResult> {
	const obscura = await findObscuraBinary()
	if (!obscura) throw new Error("obscura binary not found")
	const { stdout } = await execFileAsync(obscura, [
		"fetch",
		url,
		"--dump",
		"html",
		"--wait-until",
		"networkidle0",
		"--quiet",
	], {
		timeout: timeoutSeconds * 1000,
		maxBuffer: capBytes,
	})
	return {
		html: stdout,
		truncated: false,
		statusCode: 0,
		contentType: "text/html",
		finalUrl: url,
		ok: true,
	}
}

export async function fetchUrlMarkdown(
	url: string,
	options: { timeoutSeconds?: number; rawHtmlCapBytes?: number } = {},
): Promise<UrlMarkdownFetchResult> {
	const normalized = normalizeCacheUrl(url)
	const timeoutSeconds = Math.max(1, Math.min(120, Number(options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)))
	const rawHtmlCapBytes = Math.max(10_000, Math.min(10_000_000, Number(options.rawHtmlCapBytes ?? DEFAULT_RAW_HTML_CAP_BYTES)))
	const attempts: FetchAttempt[] = []

	async function tryExtraction(method: "http" | "obscura", loadHtml: () => Promise<RawHtmlResult>): Promise<Extract<UrlMarkdownFetchResult, { ok: true }> | null> {
		try {
			const loaded = await loadHtml()
			const base = {
				method,
				htmlBytes: Buffer.byteLength(loaded.html),
				truncated: loaded.truncated,
				statusCode: loaded.statusCode,
				contentType: loaded.contentType,
				finalUrl: loaded.finalUrl,
			}
			if (!loaded.ok) {
				attempts.push({ ...base, ok: false, reason: `http_status_${loaded.statusCode}` })
				return null
			}
			const extraction = extractArticleMarkdownResult(loaded.html, loaded.finalUrl || normalized)
			attempts.push({
				...base,
				ok: extraction.ok,
				reason: extraction.ok ? "ok" : extraction.reason,
				metrics: extraction.metrics,
			})
			if (!extraction.ok) return null
			return {
				ok: true,
				url: normalized,
				finalUrl: loaded.finalUrl || normalized,
				title: extraction.article.title,
				content: extraction.article.markdown,
				method,
				attempts,
			}
		} catch (err) {
			attempts.push({
				method,
				ok: false,
				reason: "fetch_error",
				error: err instanceof Error ? err.message : String(err),
			})
			return null
		}
	}

	const winner = await tryExtraction("http", () => fetchHtml(normalized, timeoutSeconds, rawHtmlCapBytes))
		?? await tryExtraction("obscura", () => fetchHtmlWithObscura(normalized, timeoutSeconds, rawHtmlCapBytes))
	if (winner) return winner
	return {
		ok: false,
		url: normalized,
		reason: attempts.at(-1)?.reason || "no_attempts",
		attempts,
	}
}
