import type OpenAI from "openai"
import type { Database as DatabaseType } from "better-sqlite3"
import { getSessionsHandle } from "../core/user-db"
import { boundedSummaryMaxTokens, compactStoredConversation } from "./compaction"
import { activateContextSummary, loadActiveContextSnapshot } from "./context-store"
import { recordContextDiagnostic } from "./context-diagnostics"
import { errorMessage } from "@clara/shared"

const DEFAULT_MESSAGE_INTERVAL = 10
type ContextSummaryCommit = ReturnType<typeof activateContextSummary>
const queuedByDatabase = new WeakMap<object, Map<string, Promise<ContextSummaryCommit | null>>>()

export interface BackgroundCompactionInput {
	sessionId: string
	client: OpenAI
	summaryModel: string
	wireModel: string
	contextWindow: number
	activeContextWindow?: number
	summaryMaxTokens: number
	messageInterval?: number
	signal?: AbortSignal
}

export function backgroundCompactionDue(
	sessionId: string,
	database: DatabaseType = getSessionsHandle().db,
	messageInterval = DEFAULT_MESSAGE_INTERVAL,
): boolean {
	const interval = positiveInteger(messageInterval, "messageInterval")
	const row = database
		.prepare(
			`SELECT COUNT(*) AS count
			 FROM messages m
			 WHERE m.session_id = ? AND m.kind = 'raw' AND m.state = 'final'
			   AND m.id > COALESCE(
			     (SELECT c.high_water_message_id
			      FROM session_context_state s
			      JOIN context_snapshots c ON c.id = s.active_snapshot_id
			      WHERE s.session_id = ?),
			     0
			   )`,
		)
		.get(sessionId, sessionId) as { count: number }
	return row.count >= interval
}

export async function runBackgroundContextCompaction(
	input: BackgroundCompactionInput,
	database: DatabaseType = getSessionsHandle().db,
): Promise<ContextSummaryCommit | null> {
	if (!backgroundCompactionDue(input.sessionId, database, input.messageInterval)) return null
	recordContextDiagnostic("background.started", {
		sessionId: input.sessionId,
		contextWindow: input.contextWindow,
		summaryModel: input.summaryModel,
	})
	const captured = loadActiveContextSnapshot(input.sessionId, database)
	const messages = captured.messages
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map((message) => ({
			id: message.id,
			kind: message.kind,
			role: message.role as "user" | "assistant",
			content: message.content,
		}))
	const compacted = await compactStoredConversation(input.client, input.summaryModel, messages, input.signal, {
		keepRecentTokens: 0,
		completedSteps: true,
		summaryMaxTokens: boundedSummaryMaxTokens(
			input.summaryMaxTokens,
			input.activeContextWindow ?? input.contextWindow,
		),
		contextWindow: input.contextWindow,
		wireModel: input.wireModel,
	})
	if (compacted.sourceMessageIds.length === 0) return null
	const committed = activateContextSummary(
		{
			sessionId: input.sessionId,
			expectedSnapshotId: captured.snapshotId,
			expectedMessages: captured.messages,
			content: compacted.summaryContent,
			sourceMessageIds: compacted.sourceMessageIds,
			retainedMessageIds: compacted.retainedMessageIds,
			mode: compacted.summaryMode,
			model: input.summaryModel,
		},
		database,
	)
	recordContextDiagnostic("background.completed", {
		sessionId: input.sessionId,
		snapshotId: committed.snapshotId,
		sourceMessages: committed.sourceMessageIds.length,
		mode: compacted.summaryMode,
	})
	return committed
}

export function queueBackgroundContextCompaction(
	input: BackgroundCompactionInput,
	database: DatabaseType = getSessionsHandle().db,
): Promise<ContextSummaryCommit | null> {
	let queued = queuedByDatabase.get(database)
	if (!queued) {
		queued = new Map()
		queuedByDatabase.set(database, queued)
	}
	const existing = queued.get(input.sessionId)
	if (existing) return existing
	const pending = runBackgroundContextCompaction(input, database)
		.catch((error: unknown) => {
			recordContextDiagnostic("background.failed", { sessionId: input.sessionId, error: errorMessage(error) })
			return null
		})
		.finally(() => {
			if (queued?.get(input.sessionId) === pending) queued.delete(input.sessionId)
		})
	queued.set(input.sessionId, pending)
	return pending
}

function positiveInteger(value: number | undefined, field: string): number {
	if (value === undefined) return DEFAULT_MESSAGE_INTERVAL
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${field} must be a positive integer`)
	return value
}
