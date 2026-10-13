import { stmts, getSessionsHandle } from "../core/user-db"
import type { RunViewEvent, RunViewRecord, RunViewStatus } from "./runs-view"

interface RunRecordRow {
	id: string
	title: string
	ref_id: string | null
	status: RunViewStatus
	summary: string | null
	error: string | null
	created_at: number
	updated_at: number
}

export function createChatRunRecord(input: { id: string; title: string; refId?: string | null }): RunViewRecord {
	const now = Date.now()
	stmts.insertRunRecord.run(input.id, input.title, input.refId ?? null, "running", null, null, now, now)
	return {
		id: input.id,
		kind: "chat",
		title: input.title,
		refId: input.refId ?? null,
		status: "running",
		summary: null,
		error: null,
		createdAt: now,
		updatedAt: now,
	}
}

export function finishChatRunRecord(id: string, status: RunViewStatus, error?: string | null): void {
	stmts.updateRunRecord.run(status, null, error ?? null, Date.now(), id)
}

export function listChatRunRecords(limit = 50): RunViewRecord[] {
	return (stmts.listRunRecords.all(limit) as RunRecordRow[]).map(chatRunFromRow)
}

export function getChatRunRecord(id: string): RunViewRecord | null {
	const row = stmts.getRunRecord.get(id) as RunRecordRow | undefined
	return row ? chatRunFromRow(row) : null
}

function chatRunFromRow(row: RunRecordRow): RunViewRecord {
	return {
		id: row.id,
		kind: "chat",
		title: row.title,
		refId: row.ref_id,
		status: row.status,
		summary: row.summary,
		error: row.error,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export function listChatRunEvents(runId: string, limit = 500): RunViewEvent[] {
	const db = getSessionsHandle().db
	// Older installations retain this history; current chat activity has a separate owner.
	if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_run_events'").get()) return []
	const rows = db
		.prepare("SELECT * FROM chat_run_events WHERE run_id=? ORDER BY created_at,id LIMIT ?")
		.all(runId, limit) as {
		id: number
		run_id: string
		event_type: string
		payload: string
		created_at: number
	}[]
	return rows.map((row) => {
		let payload: unknown = row.payload
		try {
			payload = JSON.parse(row.payload)
		} catch {
			/* retain historical plain text */
		}
		return { id: row.id, runId: row.run_id, eventType: row.event_type, payload, createdAt: row.created_at }
	})
}
