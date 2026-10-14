import { existingToolJobExecutor } from "../tools/jobs/service"
import { toolResultRecordPath as recordPath } from "./runtime-records"
import { chatStore, chatsDirectory } from "./file-store"
import { queuedRecords } from "./queue-store"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { readChatRecord, writeChatRecord, assertChatDirectory } from "./file-records"
import { join } from "node:path"
import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "../core/user-db"
import { boundedResultText, MODEL_RESULT_BYTES } from "../tools/result-context"
import { checkpointPage } from "./tool-checkpoints"

const DEFAULT_MAX_INLINE_TOKENS = 10_000
const lastCleanup = new Map<string, number>()
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000
const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000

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

interface StoredToolResult extends ToolResultFileRef {
	sessionId: string | null
	messageId: number | null
	toolCallId: string
	content: string
}

export const toolResultRecordPath = (id: string, root = chatsDirectory()) => recordPath(id, root)
export function toolResultRecords(root = chatsDirectory()): StoredToolResult[] {
	const directory = join(root, ".results")
	assertChatDirectory(directory)
	if (!existsSync(directory)) return []
	return readdirSync(directory)
		.filter((name) => /^[a-zA-Z0-9_-]+\.json$/.test(name))
		.map((name) => readChatRecord<StoredToolResult>(join(directory, name))!)
}

export function materializeToolResult(
	input: MaterializeInput,
	options: MaterializeOptions = {},
): { contextResult: string; file: ToolResultFileRef | null } {
	const budget = input.maxContextBytes ?? MODEL_RESULT_BYTES
	if (input.resultId)
		return {
			contextResult:
				boundedResultText(input.result, input.resultId, budget - 128) +
				`\nSaved result: ${input.resultId}${input.resultUpdatedAt === undefined ? "" : `; version=${input.resultUpdatedAt}`}.`,
			file: null,
		}
	const estimatedTokens = (options.estimateTokens ?? estimateToolResultTokens)(input.result)
	if (
		estimatedTokens <= (options.maxInlineTokens ?? DEFAULT_MAX_INLINE_TOKENS) &&
		Buffer.byteLength(input.result) <= budget
	)
		return { contextResult: input.result, file: null }
	const sha256 = createHash("sha256").update(input.result).digest("hex")
	const root = options.managedRoot ?? chatsDirectory()
	const now = (options.now ?? Date.now)()
	if (now - (lastCleanup.get(root) ?? -Infinity) >= CLEANUP_INTERVAL_MS) {
		try {
			// Reuse the existing generic job ledger for pins; never open SQLite for result storage.
			cleanupExpiredToolResults(root, existingToolJobExecutor()?.store.db, now)
			lastCleanup.set(root, now)
		} catch {
			/* Retention is opportunistic; persistence of this result still proceeds. */
		}
	}
	const id = (
		options.id ??
		(() =>
			createHash("sha256")
				.update(JSON.stringify([input.sessionId, input.toolCallId, sha256]))
				.digest("hex"))
	)()
	const path = toolResultRecordPath(id, root)
	try {
		const existing = readChatRecord<StoredToolResult>(path)
		if (existsSync(path)) {
			if (
				existing?.sha256 !== sha256 ||
				existing.sessionId !== (input.sessionId ?? null) ||
				existing.toolCallId !== input.toolCallId ||
				existing.content !== input.result
			)
				throw new Error("Tool result ID is already used")
			return { contextResult: toolResultReference(existing), file: existing }
		}
		const record: StoredToolResult = {
			id,
			path,
			expiresAt: now + RETENTION_MS,
			sha256,
			sizeBytes: Buffer.byteLength(input.result),
			estimatedTokens,
			sessionId: input.sessionId ?? null,
			messageId: input.messageId ?? null,
			toolCallId: input.toolCallId,
			content: input.result,
		}
		writeChatRecord(path, record)
		const stored = readChatRecord<StoredToolResult>(path)!
		const bytes = Buffer.from(stored.content)
		const verified = options.verifyStoredResult
			? options.verifyStoredResult(bytes, sha256)
			: createHash("sha256").update(bytes).digest("hex") === sha256
		if (!verified) {
			rmSync(path)
			throw new Error("Tool result verification failed")
		}
		return { contextResult: toolResultReference(record), file: record }
	} catch {
		// The full result is still committed to the Markdown transcript by the caller.
		return { contextResult: boundedResultText(input.result, undefined, budget), file: null }
	}
}

export function readStoredToolResult(
	resultId: string,
	sessionId: string,
	database?: DatabaseType,
	managedRoot = chatsDirectory(),
	offset = 0,
	maxCharacters = 16_000,
	maxBytes = MODEL_RESULT_BYTES - 1024,
): Promise<{ ok: true; text: string; data: Record<string, unknown> }> {
	if (resultId.startsWith("checkpoint:")) {
		try {
			const page = checkpointPage(database ?? getUserStateHandle().db, resultId, sessionId, offset, maxBytes)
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
			database ??= getUserStateHandle().db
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
	const row = readChatRecord<StoredToolResult>(toolResultRecordPath(resultId, managedRoot))
	if (row?.sessionId !== sessionId)
		return Promise.reject(new Error(`Tool result '${resultId}' is not available in this session`))
	return Promise.resolve(storedToolResultResponse(resultId, row.content, offset, maxCharacters, maxBytes))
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

export function cleanupExpiredToolResults(root = chatsDirectory(), database?: DatabaseType, now = Date.now()): number {
	const queued = new Set(
		queuedRecords()
			.filter((q) => ["queued", "running"].includes(q.status))
			.map((q) => q.session_id),
	)
	const hasJobs = database?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tool_jobs'").get()
	let deleted = 0
	for (const record of toolResultRecords(root)) {
		if (record.expiresAt > now) continue
		if (record.sessionId) {
			if (chatStore().session(record.sessionId)?.archived_at === null || queued.has(record.sessionId)) continue
			// Generic execution jobs pin their originating result while work is pending.
			if (
				hasJobs &&
				database!
					.prepare(
						`SELECT 1 FROM tool_jobs j WHERE json_extract(j.owner,'$.sessionId')=? AND
    (j.status IN ('queued','running','pending') OR EXISTS(SELECT 1 FROM tool_jobs p WHERE p.id=json_extract(j.owner,'$.parentJobId') AND p.status IN ('queued','running','pending'))) LIMIT 1`,
					)
					.get(record.sessionId)
			)
				continue
		}
		rmSync(toolResultRecordPath(record.id, root))
		deleted++
	}
	return deleted
}

export function estimateToolResultTokens(text: string): number {
	return Math.ceil(Buffer.byteLength(text, "utf8") / 3)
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
