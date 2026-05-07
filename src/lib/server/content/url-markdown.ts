import { execFile } from "node:child_process"
import { constants as fsConstants } from "node:fs"
import { access } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { extractArticleMarkdownResult, type ArticleMarkdownMetrics } from "./article-markdown.ts"

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_SECONDS = 30
const DEFAULT_RAW_HTML_CAP_BYTES = 2_000_000

interface RawHtmlResult {
	html: string
	truncated: boolean
	statusCode: number
	contentType: string
	finalUrl: string
	ok: boolean
}

export interface UrlMarkdownHtmlCapture extends RawHtmlResult {
	method: "http" | "obscura"
}

export interface FetchAttempt {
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

export interface FetchUrlMarkdownOptions {
	timeoutSeconds?: number
	rawHtmlCapBytes?: number
	onHtml?: (capture: UrlMarkdownHtmlCapture) => void | Promise<void>
}

export function normalizeHttpUrl(value: string): string {
	const raw = value.trim()
	if (!raw) throw new Error("url is required")
	const parsed = new URL(raw)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("url must be http(s)")
	parsed.hash = ""
	return parsed.toString()
}

function boundedNumber(value: number | undefined, fallback: number, min: number, max: number): number {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback
	return Math.max(min, Math.min(max, Math.floor(raw)))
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
				"User-Agent": "Mozilla/5.0 (compatible; assistant-url-reader/1.0)",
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
	options: FetchUrlMarkdownOptions = {},
): Promise<UrlMarkdownFetchResult> {
	const normalized = normalizeHttpUrl(url)
	const timeoutSeconds = boundedNumber(options.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 1, 120)
	const rawHtmlCapBytes = boundedNumber(options.rawHtmlCapBytes, DEFAULT_RAW_HTML_CAP_BYTES, 10_000, 10_000_000)
	const attempts: FetchAttempt[] = []

	async function tryExtraction(method: "http" | "obscura", loadHtml: () => Promise<RawHtmlResult>): Promise<Extract<UrlMarkdownFetchResult, { ok: true }> | null> {
		try {
			const loaded = await loadHtml()
			await options.onHtml?.({ method, ...loaded })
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
