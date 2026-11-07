import { chatsDirectory } from "./file-store"
import {
	materializeToolResult as materialize,
	type MaterializeInput,
	type ToolResultFileRef,
} from "./tool-result-files"
import { toolResultQuery } from "./tool-results-engine"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import type { ToolJobStore } from "../tools/jobs/store"
import { boundedResultText, MODEL_RESULT_BYTES } from "../tools/result-context"

/** Predecessor fixtures inject clocks, IDs and failed verification, never production policy. */
export function materializeToolResult(
	input: MaterializeInput,
	options?: {
		estimateTokens?: (text: string) => number
		maxInlineTokens?: number
		now?: () => number
		id?: () => string
		managedRoot?: string
		verifyStoredResult?: (stored: Buffer, expectedSha256: string) => boolean
	},
): { contextResult: string; file: ToolResultFileRef | null } {
	if (!options) return materialize(input)
	const fields = {
		input,
		directory: options.managedRoot ?? chatsDirectory(),
		queueDirectory: chatsDirectory(),
		now: (options.now ?? Date.now)(),
		maxInlineTokens: options.maxInlineTokens,
		estimatedTokens: options.estimateTokens?.(input.result),
	}
	if (options.id && !input.resultId && !toolResultQuery("materialize-inline", fields))
		Object.assign(fields, { id: options.id() })
	const result = toolResultQuery<{ contextResult: string; file: ToolResultFileRef | null }>(
		"materialize-context",
		fields,
		input.resultId ? undefined : getToolJobStore(),
	)
	if (
		result.file &&
		options.verifyStoredResult &&
		!options.verifyStoredResult(Buffer.from(input.result), result.file.sha256)
	) {
		toolResultQuery("result-remove", {
			directory: fields.directory,
			id: result.file.id,
			sessionId: input.sessionId,
			sha256: result.file.sha256,
		})
		return {
			contextResult: boundedResultText(input.result, undefined, input.maxContextBytes ?? MODEL_RESULT_BYTES),
			file: null,
		}
	}
	const file = result.file ? { ...result.file, content: input.result } : null
	return { ...result, file }
}

// Native query helpers retained only for predecessor and integration fixtures.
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
	return toolResultQuery("cleanup", { directory: root, queueDirectory: chatsDirectory(), now }, database)
}

/** A result stays owned by its current conversation, independent of job retirement. */
export function chatToolResultId(messageId: number | undefined, partId: string): string | undefined {
	try {
		return toolResultQuery<string | null>("message-reference", { messageId, partId }) ?? undefined
	} catch (error) {
		if (error instanceof Error && error.message === "URI malformed")
			throw new URIError(error.message, { cause: error })
		throw error
	}
}
export function parseChatToolResultId(id: string): { messageId: number; partId: string } | null {
	return toolResultQuery("parse-reference", { id })
}
export function resultRetrievalInstruction(id: string): string {
	return toolResultQuery("retrieval-instruction", { id })
}

export function createToolCheckpoint(db: ToolJobStore, ids: string[], sessionId: string, userId: string): string {
	return toolResultQuery("checkpoint-create", { ids, sessionId, userId, directory: chatsDirectory(userId) }, db)
}
export function pruneToolCheckpoints(db: ToolJobStore, root = chatsDirectory()): void {
	toolResultQuery("checkpoint-prune", { directory: root }, db)
}
export function checkpointPage(
	db: ToolJobStore,
	id: string,
	sessionId: string,
	offset = 0,
	budget = MODEL_RESULT_BYTES,
): Record<string, unknown> {
	return toolResultQuery("checkpoint-page", { id, sessionId, offset, budget }, db)
}

export function checkpointMessage(db: ToolJobStore, id: string, sessionId: string, budget: number): string {
	return toolResultQuery("checkpoint-message", { id, sessionId, budget }, db)
}
export function combineToolCheckpoints(db: ToolJobStore, ids: string[], sessionId: string, userId: string): string {
	return toolResultQuery("checkpoint-combine", { ids, sessionId, userId }, db)
}
