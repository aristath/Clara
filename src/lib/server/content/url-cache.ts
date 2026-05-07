import type { Database as DatabaseType } from "better-sqlite3"
import { getAppHandle } from "../core/app-db"
import { createLLMClient } from "../integrations/llm.ts"
import { loadSettings } from "../core/settings.ts"
import {
	fetchUrlMarkdown,
	normalizeHttpUrl,
	type FetchUrlMarkdownOptions,
	type UrlMarkdownFetchResult,
} from "./url-markdown.ts"

export { fetchUrlMarkdown } from "./url-markdown.ts"
export type { UrlMarkdownFetchResult } from "./url-markdown.ts"

export const URL_CACHE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
export const URL_CACHE_MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000
export const URL_CACHE_SUMMARY_TIMEOUT_MS = 5 * 60 * 1000
const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000
const DEFAULT_SUMMARY_INPUT_CHARS = 24_000
const DEFAULT_IN_FLIGHT_POLL_MS = 250
const MAX_FETCH_TIMEOUT_SECONDS = 120
const FETCH_ATTEMPTS_PER_URL = 2
const IN_FLIGHT_STALE_BUFFER_MS = 2 * 60 * 1000
export const URL_CACHE_IN_FLIGHT_STALE_MS =
	URL_CACHE_SUMMARY_TIMEOUT_MS +
	FETCH_ATTEMPTS_PER_URL * MAX_FETCH_TIMEOUT_SECONDS * 1000 +
	IN_FLIGHT_STALE_BUFFER_MS
const DEFAULT_IN_FLIGHT_WAIT_MS = URL_CACHE_IN_FLIGHT_STALE_MS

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

interface UrlCacheRecord extends UrlCacheEntry {
	inFlight: boolean
}

interface UrlCacheRow {
	url: string
	summary: string
	content: string
	created_at: number
	last_accessed: number
	in_flight: number
}

export interface ReadUrlOptions {
	db?: DatabaseType
	now?: number
	refresh?: boolean
	timeoutSeconds?: number
	rawHtmlCapBytes?: number
	summaryTimeoutMs?: number
	inFlightPollMs?: number
	inFlightWaitMs?: number
	fetchMarkdown?: (url: string, options: FetchUrlMarkdownOptions) => Promise<UrlMarkdownFetchResult>
	summarizeMarkdown?: (input: { url: string; content: string; title?: string }) => Promise<string>
}

function mapRow(row: UrlCacheRow): UrlCacheRecord {
	return {
		url: row.url,
		summary: row.summary,
		content: row.content,
		createdAt: row.created_at,
		lastAccessed: row.last_accessed,
		inFlight: row.in_flight === 1,
	}
}

function publicEntry(record: UrlCacheRecord): UrlCacheEntry {
	return {
		url: record.url,
		summary: record.summary,
		content: record.content,
		createdAt: record.createdAt,
		lastAccessed: record.lastAccessed,
	}
}

export function normalizeCacheUrl(value: string): string {
	return normalizeHttpUrl(value)
}

export function pruneUrlCache(db: DatabaseType = getAppHandle().db, now = Date.now()): number {
	clearStaleInFlightUrls(db, now)
	const result = db.prepare(`
		DELETE FROM url_cache
		WHERE in_flight = 0 AND (created_at < ? OR last_accessed < ?)
	`).run(now - URL_CACHE_MAX_AGE_MS, now - URL_CACHE_MAX_IDLE_MS)
	return Number(result.changes ?? 0)
}

function getUrlCacheRecord(url: string, db: DatabaseType): UrlCacheRecord | null {
	const row = db.prepare(`SELECT * FROM url_cache WHERE url = ?`).get(url) as UrlCacheRow | undefined
	return row ? mapRow(row) : null
}

export function getUrlCacheEntry(url: string, db: DatabaseType = getAppHandle().db): UrlCacheEntry | null {
	const normalized = normalizeCacheUrl(url)
	const record = getUrlCacheRecord(normalized, db)
	return record ? publicEntry(record) : null
}

function touchUrlCacheEntry(url: string, now: number, db: DatabaseType): UrlCacheRecord | null {
	db.prepare(`UPDATE url_cache SET last_accessed = ? WHERE url = ?`).run(now, url)
	return getUrlCacheRecord(url, db)
}

function ensureUrlCacheRecord(url: string, now: number, db: DatabaseType): void {
	db.prepare(`
		INSERT OR IGNORE INTO url_cache (url, summary, content, created_at, last_accessed, in_flight)
		VALUES (?, '', '', ?, ?, 0)
	`).run(url, now, now)
}

function clearStaleInFlightUrl(url: string, now: number, db: DatabaseType): void {
	db.prepare(`
		UPDATE url_cache
		SET in_flight = 0
		WHERE url = ? AND in_flight = 1 AND last_accessed < ?
	`).run(url, now - URL_CACHE_IN_FLIGHT_STALE_MS)
}

function clearStaleInFlightUrls(db: DatabaseType, now: number): void {
	db.prepare(`
		UPDATE url_cache
		SET in_flight = 0
		WHERE in_flight = 1 AND last_accessed < ?
	`).run(now - URL_CACHE_IN_FLIGHT_STALE_MS)
}

function tryAcquireUrlCacheWork(url: string, now: number, db: DatabaseType): boolean {
	ensureUrlCacheRecord(url, now, db)
	const result = db.prepare(`
		UPDATE url_cache
		SET in_flight = 1, last_accessed = ?
		WHERE url = ? AND (in_flight = 0 OR last_accessed < ?)
	`).run(now, url, now - URL_CACHE_IN_FLIGHT_STALE_MS)
	return Number(result.changes ?? 0) > 0
}

function releaseUrlCacheWork(url: string, db: DatabaseType): void {
	db.prepare(`UPDATE url_cache SET in_flight = 0 WHERE url = ?`).run(url)
}

function upsertUrlCacheEntry(entry: UrlCacheEntry, db: DatabaseType, inFlight = false): UrlCacheRecord {
	db.prepare(`
		INSERT INTO url_cache (url, summary, content, created_at, last_accessed, in_flight)
		VALUES (@url, @summary, @content, @createdAt, @lastAccessed, @inFlight)
		ON CONFLICT(url) DO UPDATE SET
			summary = excluded.summary,
			content = excluded.content,
			created_at = excluded.created_at,
			last_accessed = excluded.last_accessed,
			in_flight = excluded.in_flight
	`).run({ ...entry, inFlight: inFlight ? 1 : 0 })
	const stored = getUrlCacheRecord(entry.url, db)
	if (!stored) throw new Error(`Could not store URL cache entry for ${entry.url}`)
	return stored
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)))
}

async function waitForUrlCacheWork(url: string, db: DatabaseType, options: ReadUrlOptions): Promise<void> {
	const pollMs = Math.max(1, Math.floor(options.inFlightPollMs ?? DEFAULT_IN_FLIGHT_POLL_MS))
	const waitMs = Math.max(pollMs, Math.floor(options.inFlightWaitMs ?? DEFAULT_IN_FLIGHT_WAIT_MS))
	const deadline = Date.now() + waitMs
	while (Date.now() < deadline) {
		await delay(pollMs)
		const now = Date.now()
		clearStaleInFlightUrl(url, now, db)
		const record = getUrlCacheRecord(url, db)
		if (!record?.inFlight) return
	}
	throw new Error(`Timed out waiting for in-flight URL cache work after ${Math.ceil(waitMs / 1000)}s: ${url}`)
}

async function summarizeStoredUrl(
	url: string,
	record: UrlCacheRecord,
	db: DatabaseType,
	now: number,
	options: ReadUrlOptions,
): Promise<UrlCacheResult> {
	try {
		const summary = await summarizeUrlMarkdown(
			{ url, content: record.content },
			options.summarizeMarkdown,
			normalizedSummaryTimeoutMs(options.summaryTimeoutMs),
		)
		const stored = upsertUrlCacheEntry({ ...publicEntry(record), summary, lastAccessed: now }, db)
		return { ...publicEntry(stored), cacheStatus: "refreshed-summary" }
	} finally {
		releaseUrlCacheWork(url, db)
	}
}

async function fetchAndStoreUrl(
	url: string,
	db: DatabaseType,
	now: number,
	refresh: boolean,
	options: ReadUrlOptions,
): Promise<UrlCacheResult> {
	try {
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
		}, db, true)
		const summary = await summarizeUrlMarkdown(
			{ url, content: fetched.content, title: fetched.title },
			options.summarizeMarkdown,
			normalizedSummaryTimeoutMs(options.summaryTimeoutMs),
		)
		const stored = upsertUrlCacheEntry({ ...publicEntry(fetchedEntry), summary, lastAccessed: now }, db)
		return { ...publicEntry(stored), cacheStatus: refresh ? "refreshed" : "miss" }
	} finally {
		releaseUrlCacheWork(url, db)
	}
}

export async function readUrl(inputUrl: string, options: ReadUrlOptions = {}): Promise<UrlCacheResult> {
	const db = options.db ?? getAppHandle().db
	const url = normalizeCacheUrl(inputUrl)
	pruneUrlCache(db, options.now ?? Date.now())

	let refresh = options.refresh === true
	while (true) {
		const now = options.now ?? Date.now()
		clearStaleInFlightUrl(url, now, db)
		const record = getUrlCacheRecord(url, db)

		if (record?.inFlight) {
			await waitForUrlCacheWork(url, db, options)
			refresh = false
			continue
		}

		if (!refresh && record?.content && record.summary) {
			const touched = touchUrlCacheEntry(url, now, db)
			if (!touched) throw new Error(`Could not update URL cache access time for ${url}`)
			return { ...publicEntry(touched), cacheStatus: "hit" }
		}

		if (!refresh && record?.content) {
			if (tryAcquireUrlCacheWork(url, now, db)) return summarizeStoredUrl(url, record, db, now, options)
			await waitForUrlCacheWork(url, db, options)
			continue
		}

		if (tryAcquireUrlCacheWork(url, now, db)) return fetchAndStoreUrl(url, db, now, refresh, options)
		await waitForUrlCacheWork(url, db, options)
		refresh = false
	}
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

function normalizedSummaryTimeoutMs(value: number | undefined): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : URL_CACHE_SUMMARY_TIMEOUT_MS
	return Math.max(1, Math.min(URL_CACHE_SUMMARY_TIMEOUT_MS, Math.floor(raw)))
}

async function summarizeUrlMarkdown(
	input: { url: string; content: string; title?: string },
	summarizer?: ReadUrlOptions["summarizeMarkdown"],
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

function normalizeSummary(summary: string): string {
	return summary.trim() || "_No useful summary could be produced._"
}
