import { stmts } from "../core/user-db"

export type DurableRunKind = "chat" | "task"
export type DurableRunStatus = "running" | "done" | "error" | "cancelled" | "interrupted"

export interface DurableRunRecord {
	id: string
	kind: DurableRunKind
	title: string
	refId: string | null
	status: DurableRunStatus
	summary: string | null
	error: string | null
	createdAt: number
	updatedAt: number
}

interface RunRecordRow {
	id: string
	kind: DurableRunKind
	title: string
	ref_id: string | null
	status: DurableRunStatus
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

export interface DurableRunEvent {
	id: number
	runId: string
	eventType: string
	payload: unknown
	createdAt: number
}

let interruptedMarked = false

export function markInterruptedRunsOnce(): void {
	if (interruptedMarked) return
	interruptedMarked = true
	stmts.markRunningRunsInterrupted.run(Date.now())
}

export function createRunRecord(input: {
	id: string
	kind: DurableRunKind
	title: string
	refId?: string | null
	summary?: string | null
}): DurableRunRecord {
	const now = Date.now()
	stmts.insertRunRecord.run(input.id, input.kind, input.title, input.refId ?? null, "running", input.summary ?? null, null, now, now)
	return {
		id: input.id,
		kind: input.kind,
		title: input.title,
		refId: input.refId ?? null,
		status: "running",
		summary: input.summary ?? null,
		error: null,
		createdAt: now,
		updatedAt: now,
	}
}

export function finishRunRecord(id: string, status: DurableRunStatus, summary?: string | null, error?: string | null): void {
	stmts.updateRunRecord.run(status, summary ?? null, error ?? null, Date.now(), id)
}

export function appendRunEvent(runId: string, eventType: string, payload: unknown): void {
	stmts.appendRunEvent.run(runId, eventType, JSON.stringify(payload ?? null), Date.now())
	stmts.touchRunRecord.run(Date.now(), runId)
}

export function listRunRecords(limit = 50): DurableRunRecord[] {
	markInterruptedRunsOnce()
	return (stmts.listRunRecords.all(limit) as RunRecordRow[]).map(runFromRow)
}

export function getRunRecord(id: string): DurableRunRecord | null {
	markInterruptedRunsOnce()
	const row = stmts.getRunRecord.get(id) as RunRecordRow | undefined
	return row ? runFromRow(row) : null
}

export function listRunEvents(runId: string, limit = 500): DurableRunEvent[] {
	return (stmts.listRunEvents.all(runId, limit) as RunEventRow[]).map((row) => ({
		id: row.id,
		runId: row.run_id,
		eventType: row.event_type,
		payload: parsePayload(row.payload),
		createdAt: row.created_at,
	}))
}

function runFromRow(row: RunRecordRow): DurableRunRecord {
	return {
		id: row.id,
		kind: row.kind,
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
