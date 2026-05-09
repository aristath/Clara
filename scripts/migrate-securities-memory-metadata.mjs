#!/usr/bin/env node
import { pathToFileURL } from "node:url"
import { parseLegacySecuritiesMemory } from "../src/lib/server/memory/securities-metadata.ts"

const DEFAULT_BASE_URL = "http://127.0.0.1:3000"
const PAGE_SIZE = 100

/**
 * @typedef {{
 *   id: string;
 *   content: string;
 *   tags?: unknown;
 *   metadata?: unknown;
 * }} MemoryRecord
 */

/**
 * @typedef {{
 *   fetch?: typeof fetch;
 * }} MigrationDeps
 */

/** @param {string[]} args */
function parseFlags(args) {
	/** @type {{ baseUrl: string; execute: boolean }} */
	const options = { baseUrl: DEFAULT_BASE_URL, execute: false }
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]
		if (arg === "--execute") {
			options.execute = true
			continue
		}
		if (arg === "--base") {
			const value = args[index + 1]
			if (!value || value.startsWith("--")) throw new Error("--base requires a URL")
			options.baseUrl = value
			index++
			continue
		}
		throw new Error(`Unknown option: ${arg}`)
	}
	options.baseUrl = options.baseUrl.replace(/\/+$/, "")
	return options
}

/**
 * @param {string[]} args
 * @param {MigrationDeps} deps
 */
export async function runSecuritiesMemoryMetadataMigration(args, deps = {}) {
	const options = parseFlags(args)
	const fetcher = deps.fetch ?? fetch
	const memories = await fetchAllMemories(options.baseUrl, fetcher)
	const candidates = memories.flatMap((memory) => {
		const rewrite = parseLegacySecuritiesMemory(memory.content)
		return rewrite ? [{ memory, rewrite }] : []
	})

	if (!options.execute) {
		return JSON.stringify({
			mode: "dry-run",
			scanned: memories.length,
			candidates: candidates.length,
			sample: candidates.slice(0, 5).map(({ memory, rewrite }) => ({
				id: memory.id,
				before: memory.content,
				after: rewrite,
			})),
		}, null, 2)
	}

	const migrated = []
	const failed = []
	for (const candidate of candidates) {
		try {
			const stored = await requestJson(fetcher, `${options.baseUrl}/api/memory/dedup-store`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					memory: candidate.rewrite.content,
					tags: candidate.rewrite.tags,
					metadata: candidate.rewrite.metadata,
				}),
				signal: AbortSignal.timeout(30_000),
			})
			await requestJson(fetcher, `${options.baseUrl}/api/memory/memories/${encodeURIComponent(candidate.memory.id)}`, {
				method: "DELETE",
				signal: AbortSignal.timeout(30_000),
			})
			migrated.push({
				from: candidate.memory.id,
				action: String(stored.action ?? ""),
				to: String(stored.stored?.id ?? stored.duplicateId ?? ""),
			})
		} catch (err) {
			failed.push({
				id: candidate.memory.id,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	return JSON.stringify({
		mode: "execute",
		scanned: memories.length,
		candidates: candidates.length,
		migrated: migrated.length,
		failed,
	}, null, 2)
}

/**
 * @param {string} baseUrl
 * @param {typeof fetch} fetcher
 * @returns {Promise<MemoryRecord[]>}
 */
async function fetchAllMemories(baseUrl, fetcher) {
	const memories = []
	for (let offset = 0; ; offset += PAGE_SIZE) {
		const page = await requestJson(fetcher, `${baseUrl}/api/memory/memories?limit=${PAGE_SIZE}&offset=${offset}`, {
			signal: AbortSignal.timeout(30_000),
		})
		const items = Array.isArray(page.items) ? page.items : []
		for (const item of items) {
			if (isMemoryRecord(item)) memories.push(item)
		}
		if (items.length < PAGE_SIZE) break
	}
	return memories
}

/**
 * @param {typeof fetch} fetcher
 * @param {string} url
 * @param {RequestInit} init
 */
async function requestJson(fetcher, url, init) {
	const response = await fetcher(url, init)
	const text = await response.text()
	if (!response.ok) throw new Error(`${init.method ?? "GET"} ${url} failed with ${response.status}: ${text.slice(0, 500)}`)
	return text ? JSON.parse(text) : {}
}

/** @param {unknown} value */
function isMemoryRecord(value) {
	if (typeof value !== "object" || value === null) return false
	const record = /** @type {Record<string, unknown>} */ (value)
	return typeof record.id === "string"
		&& typeof record.content === "string"
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		console.log(await runSecuritiesMemoryMetadataMigration(process.argv.slice(2)))
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err))
		process.exitCode = 1
	}
}
