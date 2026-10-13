import { chatStore } from "./file-store"
import { queuedRecords } from "./queue-store"
import { createHash, randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "../core/user-db"
import { CLARA_DIR } from "../core/paths"
import { boundedResultText, MODEL_RESULT_BYTES } from "../tools/result-context"
import { checkpointPage } from "./tool-checkpoints"

const DEFAULT_MAX_INLINE_TOKENS = 10_000
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1_000
const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
const lastCleanupByDatabase = new WeakMap<object, number>()

export interface ToolResultFileRef {
	id: string
	path: string
	expiresAt: number
	sha256: string
	sizeBytes: number
	estimatedTokens: number
}

interface MaterializeInput {
	sessionId?: string
	messageId?: number
	toolCallId: string
	result: string
	/** Canonical ledger reference; no second copy is needed. */
	resultId?: string
	resultUpdatedAt?: number
	maxContextBytes?: number
}

interface MaterializeOptions {
	estimateTokens?: (text: string) => number
	maxInlineTokens?: number
	now?: () => number
	id?: () => string
	managedRoot?: string
	verifyStoredResult?: (stored: Buffer, expectedSha256: string) => boolean
}

export async function materializeToolResult(
	input: MaterializeInput,
	database: DatabaseType = getUserStateHandle().db,
	options: MaterializeOptions = {},
): Promise<{ contextResult: string; file: ToolResultFileRef | null }> {
	const budget = input.maxContextBytes ?? MODEL_RESULT_BYTES
	if (input.resultId)
		return {
			contextResult:
				boundedResultText(input.result, input.resultId, budget - 128) +
				`\nSaved result: ${input.resultId}${input.resultUpdatedAt === undefined ? "" : `; version=${input.resultUpdatedAt}`}.`,
			file: null,
		}
	const now = (options.now ?? Date.now)()
	await cleanupExpiredToolResultsIfDue(options.managedRoot ?? CLARA_DIR, database, now)
	const estimateTokens = options.estimateTokens ?? estimateToolResultTokens
	const estimatedTokens = estimateTokens(input.result)
	if (
		estimatedTokens <= (options.maxInlineTokens ?? DEFAULT_MAX_INLINE_TOKENS) &&
		Buffer.byteLength(input.result) <= budget
	) {
		return { contextResult: input.result, file: null }
	}

	const sha256 = createHash("sha256").update(input.result).digest("hex")
	const existing = database
		.prepare(
			"SELECT id, path, expires_at AS expiresAt, sha256, size_bytes AS sizeBytes, estimated_tokens AS estimatedTokens FROM tool_result_files WHERE session_id IS ? AND tool_call_id=? AND sha256=? AND deleted_at IS NULL LIMIT 1",
		)
		.get(input.sessionId ?? null, input.toolCallId, sha256) as ToolResultFileRef | undefined
	if (existing) return { contextResult: toolResultReference(existing), file: existing }
	const id = (options.id ?? randomUUID)()
	const day = new Date(now).toISOString().slice(0, 10)
	const extension = isCompleteJson(input.result) ? "json" : "txt"
	const relativePath = join("tool-results", day, `${id}.${extension}`)
	const publicPath = `@/${relativePath}`
	const absolutePath = toolResultAbsolutePath(publicPath, options.managedRoot ?? CLARA_DIR)
	const temporaryPath = `${absolutePath}.${randomUUID()}.tmp`
	const sizeBytes = Buffer.byteLength(input.result)
	const expiresAt = now + RETENTION_MS
	let installed = false

	try {
		await mkdir(dirname(absolutePath), { recursive: true })
		try {
			await readFile(absolutePath)
			throw new Error(`Managed tool result path already exists: ${publicPath}`)
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
		}
		await writeFile(temporaryPath, input.result, { encoding: "utf8", mode: 0o600, flag: "wx" })
		await rename(temporaryPath, absolutePath)
		installed = true
		await chmod(absolutePath, 0o600)
		const stored = await readFile(absolutePath)
		const verified = options.verifyStoredResult
			? options.verifyStoredResult(stored, sha256)
			: createHash("sha256").update(stored).digest("hex") === sha256
		if (!verified) {
			throw new Error(`Managed tool result verification failed: ${publicPath}`)
		}
		database
			.prepare(
				`INSERT INTO tool_result_files
				 (id, session_id, message_id, tool_call_id, path, sha256, size_bytes, estimated_tokens,
				  created_at, expires_at, deleted_at, content)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
			)
			.run(
				id,
				input.sessionId ?? null,
				input.messageId ?? null,
				input.toolCallId,
				publicPath,
				sha256,
				sizeBytes,
				estimatedTokens,
				now,
				expiresAt,
			)
	} catch {
		await rm(temporaryPath, { force: true }).catch(() => undefined)
		if (installed) await rm(absolutePath, { force: true }).catch(() => undefined)
		const fallbackPath = `db://tool-results/${id}`
		try {
			database
				.prepare(
					`INSERT INTO tool_result_files
				 (id, session_id, message_id, tool_call_id, path, sha256, size_bytes, estimated_tokens,
				  created_at, expires_at, deleted_at, content)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
				)
				.run(
					id,
					input.sessionId ?? null,
					input.messageId ?? null,
					input.toolCallId,
					fallbackPath,
					sha256,
					sizeBytes,
					estimatedTokens,
					now,
					expiresAt,
					input.result,
				)
			const file = { id, path: fallbackPath, expiresAt, sha256, sizeBytes, estimatedTokens }
			return { contextResult: toolResultReference(file), file }
		} catch {
			return { contextResult: boundedResultText(input.result, undefined, budget), file: null }
		}
	}

	const file = { id, path: publicPath, expiresAt, sha256, sizeBytes, estimatedTokens }
	return { contextResult: toolResultReference(file), file }
}

export function readStoredToolResult(
	resultId: string,
	sessionId: string,
	database: DatabaseType = getUserStateHandle().db,
	managedRoot = CLARA_DIR,
	offset = 0,
	maxCharacters = 16_000,
	maxBytes = MODEL_RESULT_BYTES - 1024,
): Promise<{ ok: true; text: string; data: Record<string, unknown> }> {
	if (resultId.startsWith("checkpoint:")) {
		try {
			const page = checkpointPage(database, resultId, sessionId, offset, maxBytes)
			return Promise.resolve({
				ok: true,
				text: JSON.stringify(page),
				data: { resultId, nextOffset: page.next_offset, offset, offsetUnit: "jobs" },
			})
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error("Tool result retrieval failed"))
		}
	}
	const match = /^job:([^:]+):(result|arguments|record)$/u.exec(resultId)
	const loop = /^loop:([^:]+):(\d+):result$/u.exec(resultId)
	if (match || loop) {
		try {
			const jobId = (match ?? loop)![1]
			const owner = database
				.prepare("SELECT json_extract(owner, '$.sessionId') AS session_id FROM tool_jobs WHERE id=?")
				.get(jobId) as { session_id: string | null } | undefined
			if (owner?.session_id !== sessionId)
				throw new Error(`Tool result '${resultId}' is not available in this session`)
			const record = loop
				? database
						.prepare("SELECT result AS content FROM workflow_iterations WHERE job_id=? AND iteration=?")
						.get(jobId, Number(loop[2]))
				: database
						.prepare(
							match![2] === "record"
								? "SELECT json_object('job_id',id,'call_id',call_id,'name',name,'mode',mode,'status',status,'owner',json(owner),'arguments',json(args),'result',json(result),'external',json(external),'created_at',created_at,'updated_at',updated_at) AS content FROM tool_jobs WHERE id=?"
								: match![2] === "result"
									? "SELECT result AS content FROM tool_jobs WHERE id=?"
									: "SELECT args AS content FROM tool_jobs WHERE id=?",
						)
						.get(jobId)
			const content = (record as { content: string | null } | undefined)?.content
			if (content == null) throw new Error("This job has no saved output yet; inspect its status or wait")
			return Promise.resolve(storedToolResultResponse(resultId, content, offset, maxCharacters, maxBytes))
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error("Tool result retrieval failed"))
		}
	}
	const row = database
		.prepare(
			`SELECT id, session_id, path, content FROM tool_result_files
		 WHERE id = ? AND deleted_at IS NULL`,
		)
		.get(resultId) as { id: string; session_id: string | null; path: string; content: string | null } | undefined
	if (row?.session_id !== sessionId) {
		return Promise.reject(new Error(`Tool result '${resultId}' is not available in this session`))
	}
	if (row.content !== null) {
		return Promise.resolve(storedToolResultResponse(resultId, row.content, offset, maxCharacters, maxBytes))
	}
	return readFile(toolResultAbsolutePath(row.path, managedRoot), "utf8").then((content) =>
		storedToolResultResponse(resultId, content, offset, maxCharacters, maxBytes),
	)
}

export function storedToolResultResponse(
	resultId: string,
	content: string,
	offset = 0,
	maxCharacters = 16_000,
	maxBytes = MODEL_RESULT_BYTES - 1024,
): { ok: true; text: string; data: Record<string, unknown> } {
	const page = pageToolResult(content, offset, maxCharacters, maxBytes)
	return {
		ok: true,
		text: page.text,
		data: { resultId, ...page.data },
	}
}

export function pageToolResult(
	content: string,
	offset = 0,
	maxCharacters = 16_000,
	maxBytes = MODEL_RESULT_BYTES - 1024,
): {
	text: string
	data: { offset: number; endOffset: number; totalCharacters: number; nextOffset: number | null }
} {
	const characters = [...content]
	let endOffset = Math.min(characters.length, offset + Math.min(16_000, maxCharacters))
	let chunk = characters.slice(offset, endOffset).join("")
	if (Buffer.byteLength(chunk) > maxBytes) {
		let low = offset
		let high = endOffset
		while (low < high) {
			const middle = Math.ceil((low + high) / 2)
			if (Buffer.byteLength(characters.slice(offset, middle).join("")) <= maxBytes) low = middle
			else high = middle - 1
		}
		endOffset = low
		chunk = characters.slice(offset, endOffset).join("")
	}
	return {
		text: chunk,
		data: {
			offset,
			endOffset,
			totalCharacters: characters.length,
			nextOffset: endOffset < characters.length ? endOffset : null,
		},
	}
}

async function cleanupExpiredToolResultsIfDue(managedRoot: string, database: DatabaseType, now: number): Promise<void> {
	const lastCleanup = lastCleanupByDatabase.get(database)
	if (lastCleanup !== undefined && now - lastCleanup < CLEANUP_INTERVAL_MS) return
	try {
		await cleanupExpiredToolResults(managedRoot, database, now)
		lastCleanupByDatabase.set(database, now)
	} catch {
		// Cleanup is opportunistic. A transient filesystem failure must not discard
		// the current tool result; leaving the timestamp unset retries next time.
	}
}

export function toolResultAbsolutePath(publicPath: string, managedRoot = CLARA_DIR): string {
	if (!publicPath.startsWith("@/tool-results/")) throw new Error("Path is not a managed tool result")
	const root = resolve(managedRoot)
	const absolutePath = resolve(root, publicPath.slice(2))
	const rel = relative(resolve(root, "tool-results"), absolutePath)
	if (!rel || rel.startsWith("..")) throw new Error("Path is not a managed tool result")
	return absolutePath
}

export async function cleanupExpiredToolResults(
	workspace: string,
	database: DatabaseType = getUserStateHandle().db,
	now = Date.now(),
): Promise<number> {
	const hasJobs = !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tool_jobs'").get()
	const jobPins = hasJobs
		? `AND NOT EXISTS (SELECT 1 FROM tool_jobs j WHERE json_extract(j.owner,'$.sessionId')=tool_result_files.session_id AND (j.status IN ('queued','running','pending') OR EXISTS (SELECT 1 FROM tool_jobs p WHERE p.id=json_extract(j.owner,'$.parentJobId') AND p.status IN ('queued','running','pending'))))`
		: ""
	const rows = database
		.prepare(
			`SELECT id, path, session_id FROM tool_result_files WHERE deleted_at IS NULL AND expires_at <= ?
			 ${jobPins}
			 ORDER BY expires_at`,
		)
		.all(now) as { id: string; path: string; session_id: string | null }[]
	const managedRoot = resolve(workspace, "tool-results")
	let deleted = 0
	const pinnedSessions = new Set(
		queuedRecords()
			.filter((q) => ["queued", "running"].includes(q.status))
			.map((q) => q.session_id),
	)
	for (const row of rows) {
		if (
			row.session_id &&
			(chatStore().session(row.session_id)?.archived_at === null || pinnedSessions.has(row.session_id))
		)
			continue
		if (row.path.startsWith("@/tool-results/")) {
			const absolutePath = resolve(workspace, row.path.slice(2))
			const rel = relative(managedRoot, absolutePath)
			if (!rel || rel.startsWith("..") || resolve(managedRoot, rel) !== absolutePath) continue
			await rm(absolutePath, { force: true })
		} else if (!row.path.startsWith("db://tool-results/")) continue
		database
			.prepare(`UPDATE tool_result_files SET deleted_at = ?, content = NULL WHERE id = ? AND deleted_at IS NULL`)
			.run(now, row.id)
		deleted++
	}
	return deleted
}

export function estimateToolResultTokens(text: string): number {
	return Math.ceil(Buffer.byteLength(text, "utf8") / 3)
}

function isCompleteJson(value: string): boolean {
	try {
		JSON.parse(value)
		return true
	} catch {
		return false
	}
}

function toolResultReference(file: ToolResultFileRef): string {
	const expiry = new Date(file.expiresAt).toISOString().slice(0, 10)
	return [
		"This tool result was too large to inject safely.",
		`Stored exactly as result ${file.id}.`,
		...(file.path.startsWith("@/") ? [`File copy: ${file.path}.`] : []),
		`Retention review: ${expiry}; retained while the conversation is active.`,
		`Use read_tool_result(result_id="${file.id}", offset=0, max_chars=16000) to read it in small batches.`,
	].join("\n")
}
