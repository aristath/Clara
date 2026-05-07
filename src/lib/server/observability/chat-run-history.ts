import { stmts } from "../core/user-db"
import type { RunViewEvent, RunViewRecord, RunViewStatus } from "./runs-view"

interface RunRecordRow {
	id: string
	kind: string
	title: string
	ref_id: string | null
	status: RunViewStatus
	summary: string | null
	error: string | null
	created_at: number
	updated_at: number
}

interface RunEventRow {
	id: number
	run_id: string
	event_type: string
	payload: string
	created_at: number
}

let interruptedMarked = false

export function markInterruptedChatRunsOnce(): void {
	if (interruptedMarked) return
	interruptedMarked = true
	stmts.markRunningRunsInterrupted.run(Date.now())
}

export function createChatRunRecord(input: {
	id: string
	title: string
	refId?: string | null
	summary?: string | null
}): RunViewRecord {
	const now = Date.now()
	stmts.insertRunRecord.run(input.id, "chat", input.title, input.refId ?? null, "running", input.summary ?? null, null, now, now)
	return {
		id: input.id,
		kind: "chat",
		title: input.title,
		refId: input.refId ?? null,
		status: "running",
		summary: input.summary ?? null,
		error: null,
		createdAt: now,
		updatedAt: now,
	}
}

export function finishChatRunRecord(id: string, status: RunViewStatus, summary?: string | null, error?: string | null): void {
	stmts.updateRunRecord.run(status, summary ?? null, error ?? null, Date.now(), id)
}

export function appendChatRunEvent(runId: string, eventType: string, payload: unknown): void {
	stmts.appendRunEvent.run(runId, eventType, JSON.stringify(payload ?? null), Date.now())
	stmts.touchRunRecord.run(Date.now(), runId)
}

export function listChatRunRecords(limit = 50): RunViewRecord[] {
	markInterruptedChatRunsOnce()
	return (stmts.listRunRecords.all(limit) as RunRecordRow[]).flatMap((row) => {
		const record = chatRunFromRow(row)
		return record ? [record] : []
	})
}

export function getChatRunRecord(id: string): RunViewRecord | null {
	markInterruptedChatRunsOnce()
	const row = stmts.getRunRecord.get(id) as RunRecordRow | undefined
	return row ? chatRunFromRow(row) : null
}

export function listChatRunEvents(runId: string, limit = 500): RunViewEvent[] {
	return (stmts.listRunEvents.all(runId, limit) as RunEventRow[]).map((row) => ({
		id: row.id,
		runId: row.run_id,
		eventType: row.event_type,
		payload: parsePayload(row.payload),
		createdAt: row.created_at,
	}))
}

function chatRunFromRow(row: RunRecordRow): RunViewRecord | null {
	if (row.kind !== "chat") return null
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

function parsePayload(payload: string): unknown {
	try {
		return JSON.parse(payload)
	} catch {
		return payload
	}
}
