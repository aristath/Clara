import { readUrl } from "../content/url-cache"
import type { BuiltinTool } from "./types"

const FETCH_URL_TIMEOUT_MS = 15_000

function decodeHtmlEntities(text: string): string {
	const named: Record<string, string> = {
		amp: "&",
		apos: "'",
		gt: ">",
		hellip: "...",
		laquo: "<<",
		ldquo: '"',
		lsquo: "'",
		lt: "<",
		mdash: "-",
		nbsp: " ",
		ndash: "-",
		quot: '"',
		raquo: ">>",
		rdquo: '"',
		rsquo: "'",
	}
	return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
		const lower = entity.toLowerCase()
		if (lower.startsWith("#x")) {
			const code = Number.parseInt(lower.slice(2), 16)
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
		}
		if (lower.startsWith("#")) {
			const code = Number.parseInt(lower.slice(1), 10)
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
		}
		return named[lower] ?? match
	})
}

export const contentTools: BuiltinTool[] = [
	{
		name: "read_url",
		definition: {
			type: "function",
			function: {
				name: "read_url",
				description: "Read a URL through the global cached URL store. Returns a markdown summary by default; on cache miss it fetches, extracts markdown, summarizes it, and stores both summary and content in app.sqlite.",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "Absolute http(s) URL to read." },
						include_content: { type: "boolean", description: "When true, include the full extracted markdown content in the result. Defaults to false." },
						refresh: { type: "boolean", description: "When true, bypass the cache and refresh the stored content and summary." },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url, include_content, refresh }) => {
			const result = await readUrl(String(url ?? ""), { refresh: refresh === true })
			const includeContent = include_content === true
			const text = [
				`URL: ${result.url}`,
				`Cache: ${result.cacheStatus}`,
				"",
				"## Summary",
				result.summary,
				includeContent ? "" : undefined,
				includeContent ? "## Content" : undefined,
				includeContent ? result.content : undefined,
			].filter((part): part is string => typeof part === "string").join("\n")
			return {
				ok: true,
				text,
				data: {
					url: result.url,
					cache_status: result.cacheStatus,
					created_at: result.createdAt,
					last_accessed: result.lastAccessed,
					summary_chars: result.summary.length,
					content_chars: result.content.length,
				},
			}
		},
	},

	{
		name: "fetch_url",
		definition: {
			type: "function",
			function: {
				name: "fetch_url",
				description: "Low-level uncached one-off URL fetch that returns cleaned text. Prefer read_url for tasks, chats, articles, summaries, or anything that should use the global URL cache.",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "The URL to fetch." },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url }) => {
			const controller = new AbortController()
			let timedOut = false
			const timeout = setTimeout(() => {
				timedOut = true
				controller.abort()
			}, FETCH_URL_TIMEOUT_MS)
			try {
				const res = await fetch(String(url), {
					headers: { "User-Agent": "Mozilla/5.0 (compatible; assistant-bot/1.0)" },
					signal: controller.signal,
				})
				if (!res.ok) {
					throw new Error(`Request failed with ${res.status} ${res.statusText}`)
				}
				const RAW_CAP = 500_000
				const reader = res.body?.getReader()
				let raw = ""
				let truncated = false
				if (reader) {
					const decoder = new TextDecoder()
					while (raw.length < RAW_CAP) {
						const { done, value } = await reader.read()
						if (done) break
						raw += decoder.decode(value, { stream: true })
					}
					if (raw.length >= RAW_CAP) {
						truncated = true
						controller.abort()
						try { await reader.cancel() } catch {}
					}
				} else {
					raw = await res.text()
				}
				const cleaned = raw
					.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
					.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
					.replace(/<[^>]+>/g, " ")
					.replace(/&[#a-z0-9]+;/gi, (entity) => decodeHtmlEntities(entity))
					.replace(/\s+/g, " ")
					.trim()
				const cap = 50_000
				if (cleaned.length <= cap && !truncated) return cleaned
				const body = cleaned.length <= cap ? cleaned : cleaned.slice(0, cap)
				const note = cleaned.length > cap
					? `[truncated: ${cleaned.length - cap} additional chars not shown - total ${cleaned.length}${truncated ? ", upstream cut off" : ""}]`
					: `[truncated: upstream response exceeded ${RAW_CAP} bytes]`
				return `${body}\n\n${note}`
			} catch (err) {
				if (timedOut) throw new Error(`Request timed out after ${FETCH_URL_TIMEOUT_MS / 1000}s`)
				throw err
			} finally {
				clearTimeout(timeout)
			}
		},
	},
]
