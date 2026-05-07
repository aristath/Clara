import { randomUUID } from "node:crypto"
import { appendFile, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve, sep } from "node:path"
import { errorCode } from "$lib/errors"
import { userDataDir } from "./user-context"

const DEFAULT_READ_LIMIT = 200_000
const DEFAULT_QUEUE_LIMIT = 10
const DEFAULT_LEASE_SECONDS = 3600
const MAX_QUEUE_LIMIT = 100
const MAX_LEASE_SECONDS = 86_400
const LOCK_ACQUIRE_TIMEOUT_MS = 5000
const LOCK_RETRY_MS = 50
const STALE_LOCK_TTL_MS = 30 * 60 * 1000

export type ScratchpadWriteMode = "overwrite" | "append"
export type QueueStatus = "pending" | "claimed" | "done" | "failed"
export type QueueCompleteStatus = "pending" | "done" | "failed"

export interface ScratchpadQueueEntry {
	id: string
	status: QueueStatus
	item: unknown
	attempts: number
	created_at: string
	updated_at: string
	claim_id?: string
	claimed_at?: string
	lease_until?: string
	completed_at?: string
	result?: unknown
	error?: string
}

export interface ScratchpadQueueClaim {
	id: string
	claim_id: string
	item: unknown
	attempts: number
	lease_until: string
}

export function scratchpadRoot(userId?: string): string {
	return join(userDataDir(userId), "scratchpad")
}

export function resolveScratchpadPath(path: string, root = scratchpadRoot()): string {
	const rel = String(path ?? "").trim().replace(/\\/g, "/")
	if (!rel) return resolve(root)
	if (rel.startsWith("/") || /^[a-z]:/i.test(rel)) {
		throw new Error("Scratchpad paths must be relative to the scratchpad root")
	}
	const parts = rel.split("/").filter(Boolean)
	if (parts.some((part) => part === "." || part === "..")) {
		throw new Error("Scratchpad paths may not contain . or .. segments")
	}
	const base = resolve(root)
	const target = resolve(base, ...parts)
	if (target !== base && !target.startsWith(`${base}${sep}`)) {
		throw new Error("Scratchpad path escapes the scratchpad root")
	}
	return target
}

export async function readScratchpadFile(path: string, opts: { root?: string; maxBytes?: number } = {}) {
	const target = resolveScratchpadPath(path, opts.root)
	const maxBytes = clampInt(opts.maxBytes, 1, 5_000_000, DEFAULT_READ_LIMIT)
	const info = await stat(target)
	const truncated = info.size > maxBytes
	const handle = await open(target, "r")
	let buffer: Buffer
	try {
		buffer = Buffer.alloc(Math.min(info.size, maxBytes))
		const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0)
		if (bytesRead < buffer.byteLength) buffer = buffer.subarray(0, bytesRead)
	} finally {
		await handle.close()
	}
	const content = buffer.toString("utf-8")
	return {
		path: target,
		content,
		truncated,
		bytes: info.size,
	}
}

export async function writeScratchpadFile(
	path: string,
	content: string,
	opts: { root?: string; mode?: ScratchpadWriteMode } = {},
) {
	const target = resolveScratchpadPath(path, opts.root)
	await mkdir(dirname(target), { recursive: true })
	const mode = opts.mode === "append" ? "append" : "overwrite"
	if (mode === "append") {
		await appendFile(target, content, "utf-8")
	} else {
		await atomicWriteFile(target, content)
	}
	return {
		path: target,
		bytes: Buffer.byteLength(content),
		mode,
	}
}

export async function listScratchpad(path = "", opts: { root?: string; recursive?: boolean; limit?: number } = {}) {
	const root = resolveScratchpadPath(path, opts.root)
	const base = resolve(opts.root ?? scratchpadRoot())
	const limit = clampInt(opts.limit, 1, 1000, 200)
	const results: Array<{ type: "file" | "dir"; path: string; bytes?: number; updated_at?: string }> = []

	async function visit(dir: string) {
		const entries = await readdir(dir, { withFileTypes: true })
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (results.length >= limit) return
			const fullPath = join(dir, entry.name)
			const relative = fullPath.slice(base.length + 1).replace(/\\/g, "/")
			if (entry.isDirectory()) {
				results.push({ type: "dir", path: relative })
				if (opts.recursive) await visit(fullPath)
			} else if (entry.isFile()) {
				const info = await stat(fullPath)
				results.push({
					type: "file",
					path: relative,
					bytes: info.size,
					updated_at: info.mtime.toISOString(),
				})
			}
		}
	}

	await visit(root)
	return results
}

export async function readScratchpadJson(path: string, opts: { root?: string } = {}) {
	try {
		const { content } = await readScratchpadFile(path, { root: opts.root, maxBytes: 5_000_000 })
		return JSON.parse(content)
	} catch (err: unknown) {
		if (errorCode(err) === "ENOENT") return null
		throw err
	}
}

export async function writeScratchpadJson(path: string, value: unknown, opts: { root?: string } = {}) {
	return writeScratchpadFile(path, `${JSON.stringify(value, null, 2)}\n`, { root: opts.root, mode: "overwrite" })
}

export async function pushScratchpadQueue(
	path: string,
	items: unknown[],
	opts: { root?: string; dedupeKey?: string } = {},
) {
	return withScratchpadLock(path, opts.root, async () => {
		const entries = await readQueue(path, opts.root)
		const existing = new Set<string>()
		if (opts.dedupeKey) {
			for (const entry of entries) {
				const key = dedupeValue(entry.item, opts.dedupeKey)
				if (key !== null) existing.add(key)
			}
		}

		let added = 0
		let skipped = 0
		const now = new Date().toISOString()
		for (const item of items) {
			if (opts.dedupeKey) {
				const key = dedupeValue(item, opts.dedupeKey)
				if (key !== null && existing.has(key)) {
					skipped++
					continue
				}
				if (key !== null) existing.add(key)
			}
			entries.push({
				id: randomUUID(),
				status: "pending",
				item,
				attempts: 0,
				created_at: now,
				updated_at: now,
			})
			added++
		}
		await writeQueue(path, entries, opts.root)
		return { path: resolveScratchpadPath(path, opts.root), added, skipped, total: entries.length }
	})
}

export async function claimScratchpadQueue(
	path: string,
	opts: { root?: string; limit?: number; leaseSeconds?: number } = {},
): Promise<{ path: string; claimed: ScratchpadQueueClaim[]; pending: number; total: number }> {
	return withScratchpadLock(path, opts.root, async () => {
		const entries = await readQueue(path, opts.root)
		const limit = clampInt(opts.limit, 1, MAX_QUEUE_LIMIT, DEFAULT_QUEUE_LIMIT)
		const leaseSeconds = clampInt(opts.leaseSeconds, 1, MAX_LEASE_SECONDS, DEFAULT_LEASE_SECONDS)
		const nowMs = Date.now()
		const now = new Date(nowMs).toISOString()
		const leaseUntil = new Date(nowMs + leaseSeconds * 1000).toISOString()
		const claimed: ScratchpadQueueClaim[] = []

		for (const entry of entries) {
			if (claimed.length >= limit) break
			if (!isClaimable(entry, nowMs)) continue
			const claimId = randomUUID()
			entry.status = "claimed"
			entry.claim_id = claimId
			entry.claimed_at = now
			entry.lease_until = leaseUntil
			entry.updated_at = now
			entry.attempts = (entry.attempts ?? 0) + 1
			delete entry.completed_at
			delete entry.result
			delete entry.error
			claimed.push({
				id: entry.id,
				claim_id: claimId,
				item: entry.item,
				attempts: entry.attempts,
				lease_until: leaseUntil,
			})
		}

		await writeQueue(path, entries, opts.root)
		return {
			path: resolveScratchpadPath(path, opts.root),
			claimed,
			pending: entries.filter((entry) => isClaimable(entry, nowMs)).length,
			total: entries.length,
		}
	})
}

export async function completeScratchpadQueue(
	path: string,
	claims: Array<{ id: string; claim_id?: string }>,
	status: QueueCompleteStatus,
	opts: { root?: string; result?: unknown; error?: string } = {},
) {
	return withScratchpadLock(path, opts.root, async () => {
		if (!["pending", "done", "failed"].includes(status)) throw new Error("Queue completion status must be pending, done, or failed")
		const entries = await readQueue(path, opts.root)
		const byId = new Map(entries.map((entry) => [entry.id, entry]))
		const now = new Date().toISOString()
		let updated = 0
		const missing: string[] = []
		const claimMismatch: string[] = []
		const missingClaimId: string[] = []

		for (const claim of claims) {
			const entry = byId.get(String(claim.id ?? ""))
			if (!entry) {
				missing.push(String(claim.id ?? ""))
				continue
			}
			if (entry.claim_id && !claim.claim_id) {
				missingClaimId.push(entry.id)
				continue
			}
			if (entry.claim_id && claim.claim_id !== entry.claim_id) {
				claimMismatch.push(entry.id)
				continue
			}
			entry.status = status
			entry.updated_at = now
			if (status === "pending") {
				delete entry.claim_id
				delete entry.claimed_at
				delete entry.lease_until
				delete entry.completed_at
				delete entry.result
				delete entry.error
			} else {
				entry.completed_at = now
				if (opts.result !== undefined) entry.result = opts.result
				if (opts.error !== undefined) entry.error = opts.error
				delete entry.lease_until
			}
			updated++
		}

		await writeQueue(path, entries, opts.root)
		return {
			path: resolveScratchpadPath(path, opts.root),
			updated,
			missing,
			claim_mismatch: claimMismatch,
			missing_claim_id: missingClaimId,
			total: entries.length,
		}
	})
}

async function readQueue(path: string, root?: string): Promise<ScratchpadQueueEntry[]> {
	const target = resolveScratchpadPath(path, root)
	let raw = ""
	try {
		raw = await readFile(target, "utf-8")
	} catch (err: unknown) {
		if (errorCode(err) === "ENOENT") return []
		throw err
	}
	const entries: ScratchpadQueueEntry[] = []
	for (const [index, line] of raw.split(/\r?\n/).entries()) {
		if (!line.trim()) continue
		const parsed = JSON.parse(line) as ScratchpadQueueEntry
		if (!parsed || typeof parsed !== "object" || !parsed.id || !parsed.status) {
			throw new Error(`Invalid queue entry at line ${index + 1}`)
		}
		entries.push(parsed)
	}
	return entries
}

async function writeQueue(path: string, entries: ScratchpadQueueEntry[], root?: string) {
	const target = resolveScratchpadPath(path, root)
	await mkdir(dirname(target), { recursive: true })
	const content = entries.map((entry) => JSON.stringify(entry)).join("\n")
	await atomicWriteFile(target, content ? `${content}\n` : "")
}

async function withScratchpadLock<T>(path: string, root: string | undefined, fn: () => Promise<T>): Promise<T> {
	const target = resolveScratchpadPath(path, root)
	const lockPath = join(dirname(target), `.${basename(target)}.lock`)
	await mkdir(dirname(lockPath), { recursive: true })
	const started = Date.now()
	while (true) {
		try {
			const handle = await open(lockPath, "wx")
			await handle.close()
			break
		} catch (err: unknown) {
			if (errorCode(err) !== "EEXIST") throw err
			await removeStaleLock(lockPath)
			if (Date.now() - started > LOCK_ACQUIRE_TIMEOUT_MS) throw new Error(`Timed out waiting for scratchpad lock: ${lockPath}`)
			await sleep(LOCK_RETRY_MS)
		}
	}
	try {
		return await fn()
	} finally {
		await unlink(lockPath).catch(() => {})
	}
}

async function removeStaleLock(lockPath: string) {
	try {
		const info = await stat(lockPath)
		if (Date.now() - info.mtimeMs > STALE_LOCK_TTL_MS) {
			await unlink(lockPath).catch(() => {})
		}
	} catch (err: unknown) {
		if (errorCode(err) !== "ENOENT") throw err
	}
}

async function atomicWriteFile(path: string, content: string) {
	await mkdir(dirname(path), { recursive: true })
	const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
	await writeFile(tmp, content, "utf-8")
	await rename(tmp, path)
}

function isClaimable(entry: ScratchpadQueueEntry, nowMs: number): boolean {
	if (entry.status === "pending") return true
	if (entry.status !== "claimed") return false
	const lease = Date.parse(entry.lease_until ?? "")
	return !Number.isFinite(lease) || lease <= nowMs
}

function dedupeValue(item: unknown, path: string): string | null {
	const parts = path.split(".").map((part) => part.trim()).filter(Boolean)
	let value: unknown = item
	for (const part of parts) {
		if (!value || typeof value !== "object" || Array.isArray(value)) return null
		value = (value as Record<string, unknown>)[part]
	}
	if (value === undefined || value === null) return null
	return typeof value === "string" ? value : JSON.stringify(value)
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.trunc(value)))
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}
