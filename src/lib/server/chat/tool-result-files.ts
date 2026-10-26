import { existingToolJobExecutor } from "../tools/jobs/service"
import { chatsDirectory } from "./file-store"
import { queuedRecords } from "./queue-store"
import { createHash } from "node:crypto"
import { documentIndex, documentSnapshot, updateDocument } from "./document.ts"
import type { ToolJobStore } from "../tools/jobs/store"
import { WorkflowStore } from "../tools/workflows/store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { boundedResultText, MODEL_RESULT_BYTES } from "../tools/result-context"
import { checkpointPage } from "./tool-checkpoints"
import { parseChatToolResultId } from "./tool-result-reference"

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

export function toolResultRecords(root = chatsDirectory()): StoredToolResult[] {
	return documentIndex(root).flatMap((chat) => Object.values(chat.state?.results ?? {}) as StoredToolResult[])
}
export function findToolResultRecord(id: string, root = chatsDirectory()): StoredToolResult | null {
	return toolResultRecords(root).find((record) => record.id === id) ?? null
}
function saveResult(root: string, record: StoredToolResult): void {
	if (
		!record.sessionId ||
		!updateDocument(root, record.sessionId, (chat) => {
			;((chat.state ??= {}).results ??= {})[record.id] = record
		})
	)
		throw new Error("A saved result requires an owning conversation")
}
function removeResult(root: string, record: StoredToolResult): void {
	if (record.sessionId)
		updateDocument(root, record.sessionId, (chat) => {
			delete chat.state?.results?.[record.id]
		})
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
			// Reuse the existing action inventory for result pins.
			cleanupExpiredToolResults(root, existingToolJobExecutor()?.store, now)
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
	const path = input.sessionId ? `${input.sessionId}.md#result-${id}` : ""
	try {
		const existing = findToolResultRecord(id, root)
		if (existing) {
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
		saveResult(root, record)
		const stored = findToolResultRecord(id, root)!
		const bytes = Buffer.from(stored.content)
		const verified = options.verifyStoredResult
			? options.verifyStoredResult(bytes, sha256)
			: createHash("sha256").update(bytes).digest("hex") === sha256
		if (!verified) {
			removeResult(root, record)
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
	database?: ToolJobStore,
	managedRoot = chatsDirectory(),
	offset = 0,
	maxCharacters = 16_000,
	maxBytes = MODEL_RESULT_BYTES - 1024,
): Promise<{ ok: true; text: string; data: Record<string, unknown> }> {
	if (resultId.startsWith("message:")) {
		try {
			const reference = parseChatToolResultId(resultId)!
			const message = documentSnapshot(managedRoot, sessionId)?.messages.find(
				(row) => row.id === reference.messageId,
			)
			const result = message?.content.parts.findLast(
				(part) => part.type === "tool_result" && part.id === reference.partId,
			)
			if (result?.type !== "tool_result")
				throw new Error(`Tool result '${resultId}' is not available in this session`)
			return Promise.resolve(storedToolResultResponse(resultId, result.result, offset, maxCharacters, maxBytes))
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error("Tool result retrieval failed"))
		}
	}
	if (resultId.startsWith("checkpoint:")) {
		try {
			const page = checkpointPage(database ?? getToolJobStore(), resultId, sessionId, offset, maxBytes)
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
			database ??= getToolJobStore()
			const jobId = (match ?? loop)![1]
			const job = database.getMetadata(jobId)
			if (job?.owner.sessionId !== sessionId)
				throw new Error(`Tool result '${resultId}' is not available in this session`)
			let value: unknown
			if (loop) value = new WorkflowStore(database).getResult(jobId, Number(loop[2]))
			else if (match![2] === "arguments") value = database.getArguments(jobId)
			else if (match![2] === "result") value = database.getResult(jobId)
			else
				value = {
					job_id: job.id,
					call_id: job.callId,
					name: job.name,
					mode: job.mode,
					status: job.status,
					owner: job.owner,
					arguments: database.getArguments(jobId),
					result: database.getResult(jobId),
					external: job.external,
					created_at: job.createdAt,
					updated_at: job.updatedAt,
				}
			const content = value == null ? null : JSON.stringify(value)
			if (content == null) throw new Error("This job has no saved output yet; inspect its status or wait")
			return Promise.resolve(storedToolResultResponse(resultId, content, offset, maxCharacters, maxBytes))
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error("Tool result retrieval failed"))
		}
	}
	const row = findToolResultRecord(resultId, managedRoot)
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

export function cleanupExpiredToolResults(root = chatsDirectory(), database?: ToolJobStore, now = Date.now()): number {
	const queued = new Set(
		queuedRecords()
			.filter((q) => ["queued", "running"].includes(q.status))
			.map((q) => q.session_id),
	)
	let deleted = 0
	for (const record of toolResultRecords(root)) {
		if (record.expiresAt > now) continue
		if (record.sessionId) {
			if (documentSnapshot(root, record.sessionId)?.metadata.archived_at === null || queued.has(record.sessionId))
				continue
			// Generic execution jobs pin their originating result while work is pending.
			if (
				database
					?.sessionJobs(record.sessionId)
					.some(
						(job) =>
							["queued", "running", "pending"].includes(job.status) ||
							(job.owner.parentJobId &&
								["queued", "running", "pending"].includes(
									database.getMetadata(job.owner.parentJobId)?.status ?? "",
								)),
					)
			)
				continue
		}
		removeResult(root, record)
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
