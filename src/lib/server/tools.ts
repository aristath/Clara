import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises"
import { exec } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type OpenAI from "openai"
import type { Skill } from "./skills"
import { saveAssetBuffer } from "./assets"
import { sendTelegramMessage } from "./telegram"
import { currentUserId, userDataDir } from "./user-context"
import { formatPreviousChatResults, searchPreviousChats } from "./chat-search"
import { formatChatMemoryReviewCandidates, listChatMemoryReviewCandidates, markChatMemoryReviewed } from "./chat-memory-review"
import { loadSettings } from "./settings"
import {
	claimScratchpadQueue,
	completeScratchpadQueue,
	listScratchpad,
	pushScratchpadQueue,
	readScratchpadFile,
	readScratchpadJson,
	scratchpadRoot,
	writeScratchpadFile,
	writeScratchpadJson,
} from "./scratchpad"
import {
	browserClick,
	browserClose,
	browserObserve,
	browserOpen,
	browserPress,
	browserScreenshot,
	browserType,
	browserUploadFile,
	formatBrowserObservation,
	type BrowserTarget,
} from "./browser"
import { readUrl } from "./url-cache"

const execAsync = promisify(exec)
const FETCH_URL_TIMEOUT_MS = 15_000
function researchNotesPath(): string {
	return join(userDataDir(), "research-notes.jsonl")
}

// node's exec rejects on non-zero exit but the stdout/stderr it captured is
// attached to the error — that's exactly what the LLM needs to debug. This
// helper preserves them so callers can surface the program's actual output.
async function runExec(command: string, opts: { cwd?: string; timeout?: number }): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
	try {
		const { stdout, stderr } = await execAsync(command, { ...opts, maxBuffer: 8 * 1024 * 1024 })
		return { stdout, stderr, exitCode: 0 }
	} catch (err: any) {
		const stdout = typeof err?.stdout === "string" ? err.stdout : (err?.stdout?.toString?.() ?? "")
		const stderr = typeof err?.stderr === "string" ? err.stderr : (err?.stderr?.toString?.() ?? err?.message ?? "")
		return { stdout, stderr, exitCode: typeof err?.code === "number" ? err.code : null }
	}
}

function formatExecResult(stdout: string, stderr: string, exitCode: number | null): string {
	const parts: string[] = []
	if (stdout.trim()) parts.push(stdout.trim())
	if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
	if (exitCode !== null && exitCode !== 0) parts.push(`[exit ${exitCode}]`)
	return parts.join("\n") || "(no output)"
}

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

interface BuiltinTool {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	execute: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<string | ToolResult>
}

export interface ToolResult {
	ok: boolean
	text: string
	data?: Record<string, unknown>
	artifacts?: Array<{ type: string; id?: string; path?: string; url?: string }>
}

function toolResultToText(result: string | ToolResult): string {
	if (typeof result === "string") return result
	const details: string[] = [result.text]
	if (result.data && Object.keys(result.data).length > 0) {
		details.push(`[data]\n${JSON.stringify(result.data, null, 2)}`)
	}
	if (result.artifacts?.length) {
		details.push(`[artifacts]\n${JSON.stringify(result.artifacts, null, 2)}`)
	}
	return details.filter(Boolean).join("\n")
}

const tools: BuiltinTool[] = [
	{
		name: "read_file",
		definition: {
			type: "function",
			function: {
				name: "read_file",
				description: "Read the contents of a file at the given path. Use @/ as a prefix to refer to the workspace root and ~/ for the home directory.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Path to the file. Supports @/ (workspace) and ~/ (home) prefixes." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			return readFile(String(path), "utf-8")
		},
	},

	{
		name: "write_file",
		definition: {
			type: "function",
			function: {
				name: "write_file",
				description: "Write content to a file. Creates the file if it doesn't exist. Use @/ as a prefix to refer to the workspace root and ~/ for the home directory.",
				parameters: {
					type: "object",
					properties: {
						path:    { type: "string",  description: "Path to the file. Supports @/ (workspace) and ~/ (home) prefixes." },
						content: { type: "string",  description: "Content to write." },
						append:  { type: "boolean", description: "Append to the file instead of overwriting it." },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, append }) => {
			await writeFile(String(path), String(content), {
				encoding: "utf-8",
				flag: append ? "a" : "w",
			})
			return `OK — wrote ${String(content).length} bytes to ${path}`
		},
	},

	{
		name: "list_directory",
		definition: {
			type: "function",
			function: {
				name: "list_directory",
				description: "List files and subdirectories at a path. Use @/ as a prefix to refer to the workspace root and ~/ for the home directory.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Directory path. Supports @/ (workspace) and ~/ (home) prefixes." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			const entries = await readdir(String(path), { withFileTypes: true })
			return entries
				.map((e) => `${e.isDirectory() ? "dir " : "file"} ${e.name}`)
				.join("\n")
		},
	},

	{
		name: "scratchpad_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_read",
				description: "Read a UTF-8 file from this profile's scratchpad. Paths are relative to ~/.assistant/users/<user>/scratchpad; use pipelines/<pipeline-id>/... for pipeline artifacts.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path, such as pipelines/my-pipeline/articles/pending.jsonl." },
						max_bytes: { type: "number", description: "Maximum bytes to return. Defaults to 200000 and is capped at 5000000." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, max_bytes }) => {
			const result = await readScratchpadFile(String(path ?? ""), {
				maxBytes: typeof max_bytes === "number" ? max_bytes : undefined,
			})
			const suffix = result.truncated ? `\n\n[truncated: ${result.bytes - Buffer.byteLength(result.content)} bytes not shown]` : ""
			return {
				ok: true,
				text: `${result.content}${suffix}`,
				data: { path: result.path, bytes: result.bytes, truncated: result.truncated },
			}
		},
	},

	{
		name: "scratchpad_write",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_write",
				description: "Write a UTF-8 file in this profile's scratchpad. Overwrites atomically by default; append mode is useful for markdown logs and JSONL files. Do not use this to modify managed queue files; use scratchpad_queue_* tools instead.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path." },
						content: { type: "string", description: "Content to write." },
						mode: { type: "string", enum: ["overwrite", "append"], description: "Write mode. Defaults to overwrite." },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, mode }) => {
			const result = await writeScratchpadFile(String(path ?? ""), String(content ?? ""), {
				mode: mode === "append" ? "append" : "overwrite",
			})
			return {
				ok: true,
				text: `Wrote ${result.bytes} bytes to scratchpad:${path}`,
				data: result,
			}
		},
	},

	{
		name: "scratchpad_list",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_list",
				description: "List files and directories under this profile's scratchpad.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad directory path. Defaults to the scratchpad root." },
						recursive: { type: "boolean", description: "Whether to list recursively." },
						limit: { type: "number", description: "Maximum entries. Defaults to 200 and is capped at 1000." },
					},
				},
			},
		},
		execute: async ({ path, recursive, limit }) => {
			const entries = await listScratchpad(path ? String(path) : "", {
				recursive: recursive === true,
				limit: typeof limit === "number" ? limit : undefined,
			})
			return {
				ok: true,
				text: entries.length
					? entries.map((entry) => `${entry.type} ${entry.path}${entry.bytes !== undefined ? ` ${entry.bytes} bytes` : ""}`).join("\n")
					: "(empty)",
				data: { root: scratchpadRoot(), entries },
			}
		},
	},

	{
		name: "scratchpad_json_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_json_read",
				description: "Read and parse a JSON file from the scratchpad. Returns null if the file does not exist.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path to a JSON file." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			const value = await readScratchpadJson(String(path ?? ""))
			return {
				ok: true,
				text: value === null ? "null" : JSON.stringify(value, null, 2),
				data: { path, value: value as Record<string, unknown> },
			}
		},
	},

	{
		name: "scratchpad_json_write",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_json_write",
				description: "Atomically write a JSON value to the scratchpad with pretty formatting.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad path to a JSON file." },
						value: { description: "JSON value to write." },
					},
					required: ["path", "value"],
				},
			},
		},
		execute: async ({ path, value }) => {
			const result = await writeScratchpadJson(String(path ?? ""), value)
			return {
				ok: true,
				text: `Wrote JSON to scratchpad:${path}`,
				data: result,
			}
		},
	},

	{
		name: "scratchpad_queue_push",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_queue_push",
				description: "Append one or more items to a managed JSONL scratchpad queue. Entries are given ids/status metadata. Optional dedupe_key is a dot path on each item, such as url or symbol.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad queue path, usually ending in .jsonl." },
						items: { type: "array", items: {}, description: "Items to enqueue." },
						dedupe_key: { type: "string", description: "Optional dot-path used to skip items already present in the queue." },
					},
					required: ["path", "items"],
				},
			},
		},
		execute: async ({ path, items, dedupe_key }) => {
			if (!Array.isArray(items)) throw new Error("scratchpad_queue_push requires items to be an array")
			const result = await pushScratchpadQueue(String(path ?? ""), items, {
				dedupeKey: typeof dedupe_key === "string" && dedupe_key.trim() ? dedupe_key.trim() : undefined,
			})
			return {
				ok: true,
				text: `Queued ${result.added} item${result.added === 1 ? "" : "s"} in scratchpad:${path}${result.skipped ? ` (${result.skipped} duplicate skipped)` : ""}.`,
				data: result,
			}
		},
	},

	{
		name: "scratchpad_queue_claim",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_queue_claim",
				description: "Claim pending or expired items from a managed JSONL scratchpad queue. Claimed items receive a lease and must be completed with id plus claim_id.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad queue path." },
						limit: { type: "number", description: "Maximum items to claim. Defaults to 10 and is capped at 100." },
						lease_seconds: { type: "number", description: "Claim lease duration. Defaults to 3600 and is capped at 86400." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, limit, lease_seconds }) => {
			const result = await claimScratchpadQueue(String(path ?? ""), {
				limit: typeof limit === "number" ? limit : undefined,
				leaseSeconds: typeof lease_seconds === "number" ? lease_seconds : undefined,
			})
			return {
				ok: true,
				text: result.claimed.length
					? JSON.stringify(result.claimed, null, 2)
					: "No queue items available to claim.",
				data: result as unknown as Record<string, unknown>,
			}
		},
	},

	{
		name: "scratchpad_queue_complete",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_queue_complete",
				description: "Complete, fail, or release claimed scratchpad queue items. Use id and claim_id returned by scratchpad_queue_claim; claimed entries require a matching claim_id.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Relative scratchpad queue path." },
						claims: {
							type: "array",
							items: {
								type: "object",
								properties: {
									id: { type: "string" },
									claim_id: { type: "string" },
								},
								required: ["id"],
							},
							description: "Claim descriptors returned by scratchpad_queue_claim.",
						},
						status: { type: "string", enum: ["done", "failed", "pending"], description: "done marks complete, failed records failure, pending releases back to the queue." },
						result: { description: "Optional result payload to store on done/failed entries." },
						error: { type: "string", description: "Optional error text for failed entries." },
					},
					required: ["path", "claims", "status"],
				},
			},
		},
		execute: async ({ path, claims, status, result, error }) => {
			if (!Array.isArray(claims)) throw new Error("scratchpad_queue_complete requires claims to be an array")
			const normalizedClaims = claims
				.filter((claim) => claim && typeof claim === "object")
				.map((claim) => {
					const raw = claim as Record<string, unknown>
					return {
						id: String(raw.id ?? ""),
						claim_id: raw.claim_id ? String(raw.claim_id) : undefined,
					}
				})
				.filter((claim) => claim.id)
			const finalStatus = String(status ?? "")
			if (!["done", "failed", "pending"].includes(finalStatus)) {
				throw new Error("scratchpad_queue_complete status must be done, failed, or pending")
			}
			const completed = await completeScratchpadQueue(String(path ?? ""), normalizedClaims, finalStatus as "done" | "failed" | "pending", {
				result,
				error: typeof error === "string" ? error : undefined,
			})
			return {
				ok: completed.updated === normalizedClaims.length,
				text: `Updated ${completed.updated}/${normalizedClaims.length} queue item${normalizedClaims.length === 1 ? "" : "s"} as ${finalStatus}.`,
				data: completed,
			}
		},
	},

	{
		name: "run_shell",
		definition: {
			type: "function",
			function: {
				name: "run_shell",
				description: "Run a shell command and return its stdout and stderr. The command and cwd may use @/ (workspace) and ~/ (home) prefixes — they are expanded before execution.",
				parameters: {
					type: "object",
					properties: {
						command: { type: "string", description: "Shell command to execute. Supports @/ (workspace) and ~/ (home) prefixes." },
						cwd:     { type: "string", description: "Working directory (optional). Supports @/ and ~/ prefixes." },
						timeout: { type: "number", description: "Timeout in seconds (default 30)." },
					},
					required: ["command"],
				},
			},
		},
		execute: async ({ command, cwd, timeout }) => {
			const ms = (typeof timeout === "number" ? timeout : 30) * 1000
			const { stdout, stderr, exitCode } = await runExec(String(command), {
				cwd: cwd ? String(cwd) : undefined,
				timeout: ms,
			})
			return {
				ok: exitCode === 0,
				text: formatExecResult(stdout, stderr, exitCode),
				data: { stdout, stderr, exitCode },
			}
		},
	},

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
				description: "Low-level uncached one-off URL fetch that returns cleaned text. Prefer read_url for reusable workflows, chats, articles, summaries, or anything that should use the global URL cache.",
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
				// Stream with an early cutoff so a 100MB page doesn't get fully buffered
				// just to be truncated. Cap raw bytes at ~10x the cleaned-text cap to
				// leave room for HTML markup that gets stripped.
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
					? `[truncated: ${cleaned.length - cap} additional chars not shown — total ${cleaned.length}${truncated ? ", upstream cut off" : ""}]`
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

	{
		name: "browser_open",
		definition: {
			type: "function",
			function: {
				name: "browser_open",
				description: "Open a URL in this profile's persistent Chromium browser and return the visible page state. Use for websites that need JavaScript, logins, forms, or browser-only tasks.",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "Absolute URL to open, including http:// or https://." },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url }) => {
			const targetUrl = String(url ?? "").trim()
			if (!/^https?:\/\//i.test(targetUrl)) throw new Error("browser_open requires an absolute http(s) URL")
			return formatBrowserObservation(await browserOpen(currentUserId(), targetUrl))
		},
	},

	{
		name: "browser_observe",
		definition: {
			type: "function",
			function: {
				name: "browser_observe",
				description: "Return the current browser page URL, title, visible text, and numbered interactive elements. Use before clicking, typing, uploading, or when page state changed.",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => formatBrowserObservation(await browserObserve(currentUserId())),
	},

	{
		name: "browser_click",
		definition: {
			type: "function",
			function: {
				name: "browser_click",
				description: "Click an element in the current browser page. Prefer a ref from browser_observe; selector and text matching are fallbacks.",
				parameters: {
					type: "object",
					properties: browserTargetSchema(),
				},
			},
		},
		execute: async (args) => formatBrowserObservation(await browserClick(currentUserId(), browserTargetFromArgs(args))),
	},

	{
		name: "browser_type",
		definition: {
			type: "function",
			function: {
				name: "browser_type",
				description: "Type text into an input, textarea, or contenteditable element in the current browser page. Prefer a ref from browser_observe.",
				parameters: {
					type: "object",
					properties: {
						...browserTargetSchema(),
						value: { type: "string", description: "Text to put into the target element." },
						clear: { type: "boolean", description: "Clear the existing value first. Defaults to true." },
					},
					required: ["value"],
				},
			},
		},
		execute: async (args) => {
			const text = String(args.value ?? "")
			return formatBrowserObservation(await browserType(currentUserId(), browserTargetFromArgs(args), text, args.clear !== false))
		},
	},

	{
		name: "browser_press",
		definition: {
			type: "function",
			function: {
				name: "browser_press",
				description: "Press a keyboard key in the current browser page, such as Enter, Escape, Tab, Backspace, ArrowDown, or a single letter.",
				parameters: {
					type: "object",
					properties: {
						key: { type: "string", description: "Key to press. Defaults to Enter." },
					},
				},
			},
		},
		execute: async ({ key }) => formatBrowserObservation(await browserPress(currentUserId(), key ? String(key) : "Enter")),
	},

	{
		name: "browser_upload_file",
		definition: {
			type: "function",
			function: {
				name: "browser_upload_file",
				description: "Attach a local file to a file input in the current browser page. Prefer a ref from browser_observe that points to an input type=file.",
				parameters: {
					type: "object",
					properties: {
						...browserTargetSchema(),
						path: { type: "string", description: "Local path to upload. Supports ~/." },
					},
					required: ["path"],
				},
			},
		},
		execute: async (args) => {
			const path = String(args.path ?? "").trim()
			if (!path) throw new Error("browser_upload_file requires a path")
			return formatBrowserObservation(await browserUploadFile(currentUserId(), browserTargetFromArgs(args), path))
		},
	},

	{
		name: "browser_screenshot",
		definition: {
			type: "function",
			function: {
				name: "browser_screenshot",
				description: "Capture the current browser viewport as an image and attach it to the chat.",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			const screenshot = await browserScreenshot(currentUserId())
			const asset = await saveAssetBuffer(screenshot.buffer, { filename: screenshot.filename, mimeType: "image/png", source: "tool" })
			return `Captured browser screenshot. Use this markdown in your response to display it:\n\n![Browser screenshot](${asset.url})\n\nAsset ID: ${asset.id}`
		},
	},

	{
		name: "browser_close",
		definition: {
			type: "function",
			function: {
				name: "browser_close",
				description: "Close this profile's persistent browser session. Use when a browser task is complete or the page is stuck.",
				parameters: {
					type: "object",
					properties: {},
				},
			},
		},
		execute: async () => {
			await browserClose(currentUserId())
			return "Closed browser session."
		},
	},

	{
		name: "save_research_note",
		definition: {
			type: "function",
			function: {
				name: "save_research_note",
				description: "Persist a research note with citations. Use this after research so findings have source URLs, titles, dates, snippets, and confidence attached.",
				parameters: {
					type: "object",
					properties: {
						topic: { type: "string", description: "Short topic or entity name." },
						summary: { type: "string", description: "Factual summary of the finding." },
						confidence: { type: "string", enum: ["low", "medium", "high"], description: "Confidence in the finding." },
						sources: {
							type: "array",
							items: {
								type: "object",
								properties: {
									url: { type: "string" },
									title: { type: "string" },
									date: { type: "string" },
									snippet: { type: "string" },
								},
								required: ["url"],
							},
						},
					},
					required: ["topic", "summary", "sources"],
				},
			},
		},
		execute: async ({ topic, summary, confidence, sources }) => {
			const sourceList = Array.isArray(sources)
				? sources.filter((source) => source && typeof source === "object").map((source) => {
					const raw = source as Record<string, unknown>
					return {
						url: String(raw.url ?? ""),
						title: raw.title ? String(raw.title) : undefined,
						date: raw.date ? String(raw.date) : undefined,
						snippet: raw.snippet ? String(raw.snippet) : undefined,
					}
				}).filter((source) => source.url)
				: []
			if (sourceList.length === 0) throw new Error("save_research_note requires at least one source URL")
			const note = {
				createdAt: new Date().toISOString(),
				topic: String(topic ?? "").trim(),
				summary: String(summary ?? "").trim(),
				confidence: ["low", "medium", "high"].includes(String(confidence)) ? String(confidence) : "medium",
				sources: sourceList,
			}
			const path = researchNotesPath()
			await mkdir(userDataDir(), { recursive: true })
			await appendFile(path, `${JSON.stringify(note)}\n`, "utf-8")
			return {
				ok: true,
				text: `Saved research note for ${note.topic || "untitled topic"} with ${sourceList.length} source${sourceList.length === 1 ? "" : "s"}.`,
				data: { path, topic: note.topic, sources: sourceList.length },
			}
		},
	},

	{
		name: "notify_user",
		definition: {
			type: "function",
			function: {
				name: "notify_user",
				description: "Send the user a short Telegram message. Use this for important completion notices, blockers, or updates that should reach the user away from the browser.",
				parameters: {
					type: "object",
					properties: {
						message: { type: "string", description: "The notification text to send." },
						silent: { type: "boolean", description: "If true, send without a phone notification sound." },
					},
					required: ["message"],
				},
			},
		},
		execute: async ({ message, silent }) => {
			const text = String(message ?? "").trim()
			if (!text) throw new Error("notify_user requires a non-empty message")
			const result = await sendTelegramMessage(text, { silent: silent === true })
			return {
				ok: result.ok,
				text: result.ok
					? `Sent Telegram notification in ${result.chunks} message${result.chunks === 1 ? "" : "s"}.`
					: result.message ?? "Telegram notification was not sent.",
				data: { skipped: result.skipped === true, chunks: result.chunks },
			}
		},
	},

	{
		name: "search_previous_chats",
		definition: {
			type: "function",
			function: {
				name: "search_previous_chats",
				description: "Search this profile's previous chat history by meaning. Results are prior conversation snippets, not curated long-term memories. Use when the user asks about something previously discussed or when checking past context would help.",
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description: "Semantic search query for prior chats. Use a concise phrase with the relevant topic, entity, preference, or project.",
						},
						limit: {
							type: "number",
							description: "Maximum snippets to return. Defaults to 5 and is capped at 20.",
						},
					},
					required: ["query"],
				},
			},
		},
		execute: async ({ query, limit }) => {
			const text = String(query ?? "").trim()
			if (!text) throw new Error("search_previous_chats requires a non-empty query")
			const settings = await loadSettings()
			const results = await searchPreviousChats(settings, text, { limit: typeof limit === "number" ? limit : undefined })
			return {
				ok: true,
				text: formatPreviousChatResults(results),
				data: { count: results.length },
			}
		},
	},

	{
		name: "list_chat_memory_review_candidates",
		definition: {
			type: "function",
			function: {
				name: "list_chat_memory_review_candidates",
				description: "Return bounded, profile-local chat transcript windows that have not yet been reviewed for durable memory candidates. Intended for scheduled memory-maintenance pipelines.",
				parameters: {
					type: "object",
					properties: {
						limit: {
							type: "number",
							description: "Maximum review windows to return. Defaults to 4 and is capped at 20.",
						},
						window_messages: {
							type: "number",
							description: "Maximum messages in each review window. Defaults to 16 and is capped at 80.",
						},
						older_than_minutes: {
							type: "number",
							description: "Only include messages older than this many minutes. Defaults to 45.",
						},
					},
				},
			},
		},
		execute: async ({ limit, window_messages, older_than_minutes }) => {
			const candidates = listChatMemoryReviewCandidates({
				limit: typeof limit === "number" ? limit : undefined,
				windowMessages: typeof window_messages === "number" ? window_messages : undefined,
				olderThanMinutes: typeof older_than_minutes === "number" ? older_than_minutes : undefined,
			})
			return formatChatMemoryReviewCandidates(candidates)
		},
	},

	{
		name: "mark_chat_memory_reviewed",
		definition: {
			type: "function",
			function: {
				name: "mark_chat_memory_reviewed",
				description: "Advance the memory-review cursor for a chat session after a review window has been processed.",
				parameters: {
					type: "object",
					properties: {
						session_id: {
							type: "string",
							description: "Session id from a list_chat_memory_review_candidates item.",
						},
						through_message_id: {
							type: "number",
							description: "Highest message id from the processed review window.",
						},
					},
					required: ["session_id", "through_message_id"],
				},
			},
		},
		execute: async ({ session_id, through_message_id }) => {
			markChatMemoryReviewed(String(session_id ?? ""), Number(through_message_id))
			return `Marked session ${session_id} reviewed through message ${through_message_id}.`
		},
	},

	{
		name: "edit_image",
		definition: {
			type: "function",
			function: {
				name: "edit_image",
				description: "Edit an image by running a Pillow Python snippet against a local input image and attaching the output to chat. Use this for general deterministic image edits such as recoloring, cropping, resizing, rotating, compositing, annotating, background cleanup, transparency changes, filters, and format conversion. For edits requiring new hallucinated content, explain the limitation or use another available generation backend.",
				parameters: {
					type: "object",
					properties: {
						input_path: {
							type: "string",
							description: "Local path to the source image. Use the local_path shown for attached images. Supports @/ and ~/ prefixes.",
						},
						python: {
							type: "string",
							description: "Python code to perform the edit. The tool predefines input_path, output_path, math, colorsys, Image, ImageOps, ImageEnhance, ImageFilter, ImageDraw, ImageChops, ImageColor, ImageStat, and image = Image.open(input_path).convert('RGBA'). Save to output_path, or assign a PIL Image to result/image.",
						},
						filename: {
							type: "string",
							description: "Optional filename for the edited output. Defaults to edited.png.",
						},
						alt: {
							type: "string",
							description: "Optional alt text or caption for the edited image.",
						},
					},
					required: ["input_path", "python"],
				},
			},
		},
		execute: async ({ input_path, python, filename, alt }) => {
			const workdir = await mkdtemp(join(tmpdir(), "assistant-image-edit-"))
			try {
				const outputPath = join(workdir, "output.png")
				const scriptPath = join(workdir, "edit.py")
				const script = buildImageEditScript(String(input_path), outputPath, String(python))
				await writeFile(scriptPath, script, "utf-8")
				const { stdout, stderr, exitCode } = await runExec(`python3 ${shellQuote(scriptPath)}`, { timeout: 60_000 })
				if (exitCode !== 0) {
					return `edit_image failed.\n${formatExecResult(stdout, stderr, exitCode)}`
				}
				const buffer = await readFile(outputPath)
				const asset = await saveAssetBuffer(buffer, {
					filename: filename ? String(filename) : "edited.png",
					mimeType: "image/png",
					source: "tool",
				})
				const label = alt ? String(alt) : asset.filename
				const warnings = stderr.trim() ? `\n\nWarnings:\n${stderr.trim()}` : ""
				return `Edited image. Use this markdown in your response to display it:\n\n![${label}](${asset.url})\n\nAsset ID: ${asset.id}${warnings}`
			} finally {
				// Best-effort cleanup; rm errors are not actionable for the LLM.
				await rm(workdir, { recursive: true, force: true }).catch(() => {})
			}
		},
	},

	{
		name: "attach_image",
		definition: {
			type: "function",
			function: {
				name: "attach_image",
				description: "Attach an image to the chat from a local path or a data URL. Use this after creating or locating an image so it can be shown in the final answer.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Local path to an image file. Supports @/ and ~/ prefixes." },
						data_url: { type: "string", description: "Image data URL, such as data:image/png;base64,..." },
						filename: { type: "string", description: "Display filename for the image." },
						alt: { type: "string", description: "Short alt text or caption." },
					},
				},
			},
		},
		execute: async ({ path, data_url, filename, alt }) => {
			const sourceName = filename ? String(filename) : path ? String(path).split("/").pop() || "image" : "image"
			let buffer: Buffer
			let mimeType = mimeFromFilename(sourceName) ?? "image/png"
			if (typeof data_url === "string" && data_url.trim()) {
				const parsed = parseDataUrl(data_url)
				buffer = parsed.buffer
				mimeType = parsed.mimeType
			} else if (path) {
				buffer = await readFile(String(path))
				mimeType = mimeFromFilename(String(path)) ?? mimeType
			} else {
				throw new Error("attach_image requires either path or data_url")
			}

			const asset = await saveAssetBuffer(buffer, { filename: sourceName, mimeType, source: "tool" })
			const label = alt ? String(alt) : asset.filename
			return `Attached image. Use this markdown in your response to display it:\n\n![${label}](${asset.url})\n\nAsset ID: ${asset.id}`
		},
	},
]

export interface AgentRunOpts {
	agent?: string
	systemPrompt?: string
}

export interface PipelineEnqueueOpts {
	inputs?: Record<string, string>
	title?: string
	dedupeKey?: string
	priority?: number
}

export interface ToolContext {
	skills?: Skill[]
	agentRunner?: (prompt: string, opts?: AgentRunOpts) => Promise<string>
	pipelineRunner?: (nameOrSlug: string, inputs?: Record<string, string>) => Promise<string>
	pipelineEnqueuer?: (nameOrSlug: string, opts?: PipelineEnqueueOpts) => Promise<string>
}

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = tools.map((t) => t.definition)

	if (ctx?.pipelineRunner) {
		result.push({
			type: "function",
			function: {
				name: "run_pipeline",
				description: "Run a named pipeline as a sub-task and return its final output. Use this to delegate structured multi-step work to a predefined pipeline.",
				parameters: {
					type: "object",
					properties: {
						pipeline: {
							type: "string",
							description: "Name or slug of the pipeline to run.",
						},
						inputs: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "Optional key-value pairs to inject as inputs. The pipeline can reference them as {{key.output}}.",
						},
					},
					required: ["pipeline"],
				},
			},
		})
	}

	if (ctx?.pipelineEnqueuer) {
		result.push({
			type: "function",
			function: {
				name: "enqueue_pipeline",
				description: "Queue a pipeline to run later through the device-wide scheduler. Use this to fan out independent pipeline jobs without blocking the current pipeline.",
				parameters: {
					type: "object",
					properties: {
						pipeline: {
							type: "string",
							description: "Name or slug of the pipeline to queue.",
						},
						inputs: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "Optional key-value inputs. The queued pipeline can reference them as {{key.output}}.",
						},
						title: {
							type: "string",
							description: "Optional human-readable queue title, such as Generate queries for EXAMPLE.US.",
						},
						dedupe_key: {
							type: "string",
							description: "Optional key used to avoid duplicate queued/claimed/running work, such as pipeline-id:EXAMPLE.US.",
						},
						priority: {
							type: "number",
							description: "Optional queue priority. Higher priority runs first.",
						},
					},
					required: ["pipeline"],
				},
			},
		})
	}

	if (ctx?.agentRunner) {
		result.push({
			type: "function",
			function: {
				name: "spawn_agent",
				description: "Spawn an independent subagent with its own context window to handle a focused task. The subagent runs in isolation and returns its final output. Use this to delegate research, analysis, or any task that would otherwise pollute the current context.",
				parameters: {
					type: "object",
					properties: {
						prompt: {
							type: "string",
							description: "The task for the subagent. Be self-contained — include all context it needs since it shares no history with the current conversation.",
						},
						agent: {
							type: "string",
							description: "Name of a configured agent to use (provides its system prompt and temperature). If omitted, uses the default model with no system prompt.",
						},
						system_prompt: {
							type: "string",
							description: "Custom system prompt for the subagent. Ignored when agent is specified.",
						},
					},
					required: ["prompt"],
				},
			},
		})
	}

	const skills = ctx?.skills ?? []
	if (skills.length > 0) {
		const listing = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
		result.push({
			type: "function",
			function: {
				name: "use_skill",
				description: `Load a skill to gain specialised capabilities for the current task. Call this when a user's request matches a skill's purpose — the skill's instructions will be returned for you to follow.\n\nAvailable skills:\n${listing}`,
				parameters: {
					type: "object",
					properties: {
						name: {
							type: "string",
							enum: skills.map((s) => s.name),
							description: "Name of the skill to load.",
						},
					},
					required: ["name"],
				},
			},
		})
	}

	return result
}

export async function callBuiltinTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext
): Promise<string | null> {
	if (name === "run_pipeline") {
		if (!ctx?.pipelineRunner) return "run_pipeline is not available in this context."
		const pipeline = String(args.pipeline ?? "")
		const rawInputs = args.inputs
		const inputs = (rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs))
			? Object.fromEntries(Object.entries(rawInputs as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
			: undefined
		return ctx.pipelineRunner(pipeline, inputs)
	}

	if (name === "enqueue_pipeline") {
		if (!ctx?.pipelineEnqueuer) return "enqueue_pipeline is not available in this context."
		const pipeline = String(args.pipeline ?? "")
		const rawInputs = args.inputs
		const inputs = (rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs))
			? Object.fromEntries(Object.entries(rawInputs as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
			: undefined
		const title = args.title ? String(args.title) : undefined
		const dedupeKey = args.dedupe_key ? String(args.dedupe_key) : undefined
		const priority = typeof args.priority === "number" && Number.isFinite(args.priority) ? Math.floor(args.priority) : undefined
		return ctx.pipelineEnqueuer(pipeline, { inputs, title, dedupeKey, priority })
	}

	if (name === "spawn_agent") {
		if (!ctx?.agentRunner) return "spawn_agent is not available in this context."
		const prompt       = String(args.prompt ?? "")
		const agent        = args.agent        ? String(args.agent)        : undefined
		const systemPrompt = args.system_prompt ? String(args.system_prompt) : undefined
		return ctx.agentRunner(prompt, { agent, systemPrompt })
	}

	if (name === "use_skill") {
		const skillName = String(args.name ?? "")
		const skill = ctx?.skills?.find((s) => s.name === skillName)
		if (!skill) return `Skill '${skillName}' not found.`
		return `# Skill: ${skill.name}\n\n${skill.content}`
	}

	const tool = tools.find((t) => t.name === name)
	if (!tool) return null
	return toolResultToText(await tool.execute(args, ctx))
}

function parseDataUrl(value: string): { mimeType: string; buffer: Buffer } {
	const match = value.match(/^data:([^;,]+);base64,(.+)$/s)
	if (!match) throw new Error("data_url must be a base64 data URL")
	return {
		mimeType: match[1],
		buffer: Buffer.from(match[2], "base64"),
	}
}

function mimeFromFilename(filename: string): string | null {
	const lower = filename.toLowerCase()
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
	if (lower.endsWith(".png")) return "image/png"
	if (lower.endsWith(".gif")) return "image/gif"
	if (lower.endsWith(".webp")) return "image/webp"
	if (lower.endsWith(".svg")) return "image/svg+xml"
	return null
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

function browserTargetSchema(): Record<string, unknown> {
	return {
		ref: { type: "string", description: "Numbered element ref from browser_observe." },
		selector: { type: "string", description: "CSS selector fallback, used when no ref is available." },
		text: { type: "string", description: "Visible element text fallback, used when no ref or selector is available." },
	}
}

function browserTargetFromArgs(args: Record<string, unknown>): BrowserTarget {
	const target: BrowserTarget = {}
	if (args.ref !== undefined && String(args.ref).trim()) target.ref = String(args.ref).trim()
	if (args.selector !== undefined && String(args.selector).trim()) target.selector = String(args.selector).trim()
	if (args.text !== undefined && String(args.text).trim()) target.text = String(args.text).trim()
	if (!target.ref && !target.selector && !target.text) {
		throw new Error("Browser action requires one of ref, selector, or text. Call browser_observe first when unsure.")
	}
	return target
}

function buildImageEditScript(inputPath: string, outputPath: string, userCode: string): string {
	return `
from pathlib import Path
import colorsys
import math
from PIL import Image, ImageOps, ImageEnhance, ImageFilter, ImageDraw, ImageChops, ImageColor, ImageStat

input_path = ${JSON.stringify(inputPath)}
output_path = ${JSON.stringify(outputPath)}
image = Image.open(input_path).convert("RGBA")
result = None

${userCode}

if not Path(output_path).exists():
    if result is not None:
        result.save(output_path)
    elif image is not None:
        image.save(output_path)

if not Path(output_path).exists():
    raise RuntimeError("edit_image code must save an image to output_path or assign a PIL Image to result/image")
`.trimStart()
}
