import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { errorCode } from "$lib/errors"
import {
	DEFAULT_LEASE_SECONDS,
	DEFAULT_QUEUE_LIMIT,
	LOCK_ACQUIRE_TIMEOUT_MS,
	LOCK_RETRY_MS,
	MAX_LEASE_SECONDS,
	MAX_QUEUE_LIMIT,
	STALE_LOCK_TTL_MS,
} from "./constants"
import { resolveScratchpadPath } from "./paths"
import type { QueueCompleteStatus, ScratchpadQueueClaim, ScratchpadQueueEntry } from "./types"
import { atomicWriteFile, clampInt, sleep } from "./utils"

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
		if (!["pending", "done", "failed"].includes(status)) {
			throw new Error("Queue completion status must be pending, done, or failed")
		}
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
			if (Date.now() - started > LOCK_ACQUIRE_TIMEOUT_MS) {
				throw new Error(`Timed out waiting for scratchpad lock: ${lockPath}`)
			}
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
