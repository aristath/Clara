import { createHash } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import { normalizeContent, parseStoredContent, serializeContent, type MessageContent } from "$lib/types/chat"
import { getSessionsHandle } from "../core/user-db"

export type SummaryMode = "semantic" | "single_sentence" | "reference_only"

export interface ActivateContextSummaryInput {
	sessionId: string
	expectedSnapshotId: number | null
	content: unknown
	sourceMessageIds: number[]
	retainedMessageIds: number[]
	mode: SummaryMode
	model?: string
	hierarchyLevel?: number
	/** Async delivery can append to an already-finalized message while summarization runs. */
	expectedMessages?: { id: number; content: unknown }[]
}

export class StaleContextSnapshotError extends Error {
	constructor(sessionId: string) {
		super(`Active context changed while session '${sessionId}' was being compacted`)
		this.name = "StaleContextSnapshotError"
	}
}

export interface ActiveContextSnapshot {
	snapshotId: number | null
	highWaterMessageId: number | null
	messages: ContextMessage[]
}

export interface ContextMessage {
	id: number
	sessionId: string
	role: string
	content: MessageContent
	kind: "raw" | "summary"
	createdAt: number
}

export interface ActiveContextSummary {
	snapshotId: number
	summaryMessageId: number
	content: MessageContent
	coveredThroughMessageId: number
	sourceMessageCount: number
	hierarchyLevel: number
	createdAt: number
}

interface StoredContextRow {
	id: number
	session_id: string
	role: string
	content: string
	kind: "raw" | "summary"
	state: "streaming" | "final"
	created_at: number
}

export function activateContextSummary(
	input: ActivateContextSummaryInput,
	database: DatabaseType = getSessionsHandle().db,
): {
	summaryMessageId: number
	snapshotId: number
	highWaterMessageId: number
	sourceMessageIds: number[]
} {
	const sourceIds = uniquePositiveIds(input.sourceMessageIds)
	const retainedIds = uniquePositiveIds(input.retainedMessageIds)
	if (sourceIds.length === 0) throw new Error("A context summary requires at least one source message")
	if (sourceIds.some((id) => retainedIds.includes(id))) {
		throw new Error("A message cannot be both summarized and retained")
	}
	if (
		input.hierarchyLevel !== undefined &&
		(input.hierarchyLevel < 0 || !Number.isSafeInteger(input.hierarchyLevel))
	) {
		throw new Error("Summary hierarchy level must be a non-negative integer")
	}

	return database.transaction(() => {
		const active = database
			.prepare(`SELECT active_snapshot_id FROM session_context_state WHERE session_id = ?`)
			.get(input.sessionId) as { active_snapshot_id: number | null } | undefined
		if ((active?.active_snapshot_id ?? null) !== input.expectedSnapshotId) {
			throw new StaleContextSnapshotError(input.sessionId)
		}
		const allIds = uniquePositiveIds([...sourceIds, ...retainedIds])
		const rows = loadRowsByIds(database, allIds)
		if (
			rows.length !== allIds.length ||
			rows.some((row) => row.session_id !== input.sessionId || row.state !== "final")
		) {
			throw new Error(`Context sources must be finalized messages from session '${input.sessionId}'`)
		}
		const byId = new Map(rows.map((row) => [row.id, row]))
		assertCapturedMessages(input.sessionId, rows, input.expectedMessages)
		const hierarchyLevel = input.hierarchyLevel ?? inferredHierarchyLevel(sourceIds, database)
		const digest = createHash("sha256")
		for (const id of sourceIds) {
			const row = byId.get(id)!
			digest.update(`${row.id}\0${row.content}\0`)
		}

		const now = Date.now()
		const inserted = database
			.prepare(
				`INSERT INTO messages (session_id, role, content, kind, state, finalized_at, created_at)
				 VALUES (?, 'assistant', ?, 'summary', 'final', ?, ?)`,
			)
			.run(input.sessionId, serializeContent(normalizeContent(input.content)), now, now)
		const summaryMessageId = Number(inserted.lastInsertRowid)
		const estimatedTokens = estimateStoredTokens(serializeContent(normalizeContent(input.content)))
		database
			.prepare(
				`INSERT INTO message_summaries
				 (summary_message_id, mode, hierarchy_level, model, prompt_version, source_digest, estimated_tokens, created_at)
				 VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
			)
			.run(
				summaryMessageId,
				input.mode,
				hierarchyLevel,
				input.model ?? null,
				digest.digest("hex"),
				estimatedTokens,
				now,
			)

		const insertSource = database.prepare(
			`INSERT INTO summary_sources (summary_message_id, source_message_id, ordinal) VALUES (?, ?, ?)`,
		)
		sourceIds.forEach((id, ordinal) => insertSource.run(summaryMessageId, id, ordinal))

		const rawIds: number[] = []
		for (const id of sourceIds) {
			const row = byId.get(id)!
			if (row.kind === "raw") rawIds.push(id)
			else {
				const nested = database
					.prepare(
						`SELECT raw_message_id FROM summary_raw_sources WHERE summary_message_id = ? ORDER BY ordinal`,
					)
					.all(id) as { raw_message_id: number }[]
				rawIds.push(...nested.map((entry) => entry.raw_message_id))
			}
		}
		const flattenedRawIds = uniquePositiveIds(rawIds)
		const insertRawSource = database.prepare(
			`INSERT INTO summary_raw_sources (summary_message_id, raw_message_id, ordinal) VALUES (?, ?, ?)`,
		)
		flattenedRawIds.forEach((id, ordinal) => insertRawSource.run(summaryMessageId, id, ordinal))

		const highWaterMessageId = Math.max(...flattenedRawIds, ...retainedIds)
		const snapshot = database
			.prepare(
				`INSERT INTO context_snapshots
				 (session_id, high_water_message_id, supersedes_snapshot_id, created_at) VALUES (?, ?, ?, ?)`,
			)
			.run(input.sessionId, highWaterMessageId, active?.active_snapshot_id ?? null, now)
		const snapshotId = Number(snapshot.lastInsertRowid)
		const insertItem = database.prepare(
			`INSERT INTO context_snapshot_items (snapshot_id, ordinal, message_id) VALUES (?, ?, ?)`,
		)
		const contextIds = [summaryMessageId, ...retainedIds]
		contextIds.forEach((id, ordinal) => insertItem.run(snapshotId, ordinal, id))
		database
			.prepare(
				`INSERT INTO session_context_state (session_id, active_snapshot_id) VALUES (?, ?)
				 ON CONFLICT(session_id) DO UPDATE SET active_snapshot_id = excluded.active_snapshot_id`,
			)
			.run(input.sessionId, snapshotId)

		return { summaryMessageId, snapshotId, highWaterMessageId, sourceMessageIds: sourceIds }
	})()
}

function inferredHierarchyLevel(sourceMessageIds: number[], database: DatabaseType): number {
	const placeholders = sourceMessageIds.map(() => "?").join(", ")
	const row = database
		.prepare(
			`SELECT MAX(hierarchy_level) AS level FROM message_summaries WHERE summary_message_id IN (${placeholders})`,
		)
		.get(...sourceMessageIds) as { level: number | null }
	return row.level === null ? 0 : row.level + 1
}

export function loadActiveContext(
	sessionId: string,
	database: DatabaseType = getSessionsHandle().db,
): ContextMessage[] {
	return loadActiveContextSnapshot(sessionId, database).messages
}

/** Persist emergency eviction as a retained-message snapshot, never as a semantic summary. */
export function activateTrimmedContext(
	input: {
		sessionId: string
		expectedSnapshotId: number | null
		retainedMessageIds: number[]
		coveredMessageIds: number[]
		expectedMessages?: { id: number; content: unknown }[]
	},
	database: DatabaseType = getSessionsHandle().db,
): { snapshotId: number; highWaterMessageId: number } {
	return database.transaction(() => {
		const active = database
			.prepare("SELECT active_snapshot_id FROM session_context_state WHERE session_id=?")
			.get(input.sessionId) as { active_snapshot_id: number | null } | undefined
		if ((active?.active_snapshot_id ?? null) !== input.expectedSnapshotId)
			throw new StaleContextSnapshotError(input.sessionId)
		const covered = uniquePositiveIds(input.coveredMessageIds)
		const kept = uniquePositiveIds(input.retainedMessageIds)
		const rows = loadRowsByIds(database, covered)
		if (
			!covered.length ||
			rows.length !== covered.length ||
			rows.some((row) => row.session_id !== input.sessionId || row.state !== "final") ||
			kept.some((id) => !covered.includes(id))
		)
			throw new Error("Trimmed context requires finalized sources from its conversation")
		assertCapturedMessages(input.sessionId, rows, input.expectedMessages)
		const highWaterMessageId = Math.max(...covered)
		const result = database
			.prepare(
				"INSERT INTO context_snapshots(session_id,high_water_message_id,supersedes_snapshot_id,created_at) VALUES(?,?,?,?)",
			)
			.run(input.sessionId, highWaterMessageId, active?.active_snapshot_id ?? null, Date.now())
		const snapshotId = Number(result.lastInsertRowid)
		const insert = database.prepare(
			"INSERT INTO context_snapshot_items(snapshot_id,ordinal,message_id) VALUES(?,?,?)",
		)
		kept.forEach((id, index) => insert.run(snapshotId, index, id))
		database
			.prepare(
				"INSERT INTO session_context_state(session_id,active_snapshot_id) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET active_snapshot_id=excluded.active_snapshot_id",
			)
			.run(input.sessionId, snapshotId)
		return { snapshotId, highWaterMessageId }
	})()
}

function assertCapturedMessages(
	sessionId: string,
	rows: StoredContextRow[],
	expected: { id: number; content: unknown }[] = [],
) {
	const byId = new Map(rows.map((row) => [row.id, row]))
	for (const message of expected) {
		const row = byId.get(message.id)
		if (
			row &&
			serializeContent(parseStoredContent(row.content)) !== serializeContent(normalizeContent(message.content))
		)
			throw new StaleContextSnapshotError(sessionId)
	}
}

export function loadActiveContextSnapshot(
	sessionId: string,
	database: DatabaseType = getSessionsHandle().db,
): ActiveContextSnapshot {
	const active = database
		.prepare(
			`SELECT s.active_snapshot_id, c.high_water_message_id
			 FROM session_context_state s
			 LEFT JOIN context_snapshots c ON c.id = s.active_snapshot_id
			 WHERE s.session_id = ?`,
		)
		.get(sessionId) as { active_snapshot_id: number | null; high_water_message_id: number | null } | undefined
	let rows: StoredContextRow[]
	if (!active?.active_snapshot_id || active.high_water_message_id === null) {
		rows = database
			.prepare(
				`SELECT * FROM messages
				 WHERE session_id = ? AND kind = 'raw' AND state = 'final' ORDER BY id`,
			)
			.all(sessionId) as StoredContextRow[]
	} else {
		const snapshotRows = database
			.prepare(
				`SELECT m.* FROM context_snapshot_items i
				 JOIN messages m ON m.id = i.message_id
				 WHERE i.snapshot_id = ? ORDER BY i.ordinal`,
			)
			.all(active.active_snapshot_id) as StoredContextRow[]
		const tailRows = database
			.prepare(
				`SELECT * FROM messages
				 WHERE session_id = ? AND kind = 'raw' AND state = 'final' AND id > ? ORDER BY id`,
			)
			.all(sessionId, active.high_water_message_id) as StoredContextRow[]
		rows = [...snapshotRows, ...tailRows]
	}
	const messages = rows.map((row) => ({
		id: row.id,
		sessionId: row.session_id,
		role: row.role,
		content: parseStoredContent(row.content),
		kind: row.kind,
		createdAt: row.created_at,
	}))
	return {
		snapshotId: active?.active_snapshot_id ?? null,
		highWaterMessageId: active?.high_water_message_id ?? null,
		messages,
	}
}

export function loadActiveContextSummaries(
	sessionId: string,
	database: DatabaseType = getSessionsHandle().db,
): ActiveContextSummary[] {
	const rows = database
		.prepare(
			`SELECT c.id AS snapshot_id, m.id AS summary_message_id, m.content, m.created_at,
			        ms.hierarchy_level, COUNT(r.raw_message_id) AS source_message_count,
			        MAX(r.raw_message_id) AS covered_through_message_id
			 FROM session_context_state s
			 JOIN context_snapshots c ON c.id = s.active_snapshot_id
			 JOIN context_snapshot_items i ON i.snapshot_id = c.id
			 JOIN messages m ON m.id = i.message_id AND m.kind = 'summary'
			 JOIN message_summaries ms ON ms.summary_message_id = m.id
			 JOIN summary_raw_sources r ON r.summary_message_id = m.id
			 WHERE s.session_id = ?
			 GROUP BY c.id, m.id, m.content, m.created_at, ms.hierarchy_level, i.ordinal
			 ORDER BY i.ordinal`,
		)
		.all(sessionId) as {
		snapshot_id: number
		summary_message_id: number
		content: string
		created_at: number
		hierarchy_level: number
		source_message_count: number
		covered_through_message_id: number
	}[]
	return rows.map((row) => ({
		snapshotId: row.snapshot_id,
		summaryMessageId: row.summary_message_id,
		content: parseStoredContent(row.content),
		coveredThroughMessageId: row.covered_through_message_id,
		sourceMessageCount: row.source_message_count,
		hierarchyLevel: row.hierarchy_level,
		createdAt: row.created_at,
	}))
}

function loadRowsByIds(database: DatabaseType, ids: number[]): StoredContextRow[] {
	const placeholders = ids.map(() => "?").join(", ")
	return database.prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`).all(...ids) as StoredContextRow[]
}

function uniquePositiveIds(ids: number[]): number[] {
	const unique = [...new Set(ids)]
	if (unique.some((id) => !Number.isSafeInteger(id) || id <= 0))
		throw new Error("Message IDs must be positive integers")
	return unique
}

function estimateStoredTokens(value: string): number {
	return Math.ceil(value.length / 4)
}
