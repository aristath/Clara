import { existingToolJobExecutor } from "../tools/jobs/service"
import { chatsDirectory } from "./file-store"
import type { ToolJobStore } from "../tools/jobs/store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { boundedResultText, MODEL_RESULT_BYTES } from "../tools/result-context"
import { toolResultQuery } from "./tool-results-engine.ts"

const lastCleanup = new Map<string, number>()
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000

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
	const root = options.managedRoot ?? chatsDirectory(),
		now = (options.now ?? Date.now)()
	const fields = {
		directory: root,
		input,
		now,
		maxInlineTokens: options.maxInlineTokens,
		estimatedTokens: options.estimateTokens?.(input.result),
		queueDirectory: chatsDirectory(),
		cleanupDue: now - (lastCleanup.get(root) ?? -Infinity) >= CLEANUP_INTERVAL_MS,
	}
	// Custom allocators are invoked only for results the native owner will store.
	if (options.id && toolResultQuery<boolean>("materialize-inline", fields))
		return { contextResult: input.result, file: null }
	const id = options.id?.()
	try {
		const saved = toolResultQuery<{
			kind: string
			record?: Omit<StoredToolResult, "content">
			existing?: boolean
			cleaned?: boolean
		}>("materialize", { ...fields, ...(id === undefined ? {} : { id }) }, existingToolJobExecutor()?.store)
		if (saved.cleaned) lastCleanup.set(root, now)
		if (saved.kind === "inline") return { contextResult: input.result, file: null }
		// Core already holds these exact bytes; do not copy them back over the pipe.
		const record = { ...saved.record!, content: input.result }
		if (
			!saved.existing &&
			options.verifyStoredResult &&
			!options.verifyStoredResult(Buffer.from(input.result), record.sha256)
		) {
			toolResultQuery("result-remove", {
				directory: root,
				id: record.id,
				sessionId: record.sessionId,
				sha256: record.sha256,
			})
			throw new Error("Tool result verification failed")
		}
		return { contextResult: toolResultReference(record), file: record }
	} catch {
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
	try {
		const jobs = /^(?:job:|loop:|checkpoint:)/u.test(resultId) ? (database ?? getToolJobStore()) : undefined
		return Promise.resolve(
			toolResultQuery(
				"read",
				{
					directory: resultId.startsWith("checkpoint:") ? chatsDirectory() : managedRoot,
					id: resultId,
					sessionId,
					offset,
					maximum: maxCharacters,
					budget: maxBytes,
				},
				jobs,
			),
		)
	} catch (error) {
		return Promise.reject(error instanceof Error ? error : new Error("Tool result retrieval failed"))
	}
}
export function pageToolResult(
	content: string,
	offset = 0,
	maxCharacters = 16_000,
	maxBytes = MODEL_RESULT_BYTES - 1024,
): { text: string; data: { offset: number; endOffset: number; totalCharacters: number; nextOffset: number | null } } {
	return toolResultQuery("page", { content, offset, maximum: maxCharacters, budget: maxBytes })
}
export function cleanupExpiredToolResults(root = chatsDirectory(), database?: ToolJobStore, now = Date.now()): number {
	const fields = { directory: root, queueDirectory: chatsDirectory(), now }
	const targets = toolResultQuery<unknown[]>("retention-plan", fields, database)
	return toolResultQuery("retention-apply", { ...fields, targets }, database)
}
export function estimateToolResultTokens(text: string): number {
	return toolResultQuery("estimate", { content: text })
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
