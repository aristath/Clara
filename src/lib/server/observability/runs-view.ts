import type { PlaybookRun, PlaybookRunEvent, PlaybookRunStatus } from "../core/app-store"

type RunViewKind = "chat" | "playbook"
export type RunViewStatus = "running" | "done" | "error" | "cancelled" | "interrupted"

export interface RunViewRecord {
	id: string
	kind: RunViewKind
	title: string
	refId: string | null
	status: RunViewStatus
	summary: string | null
	error: string | null
	createdAt: number
	updatedAt: number
}

export interface RunViewEvent {
	id: number
	runId: string
	eventType: string
	payload: unknown
	createdAt: number
}

function playbookRunStatusToRunStatus(status: PlaybookRunStatus): RunViewStatus {
	if (status === "succeeded") return "done"
	if (status === "failed") return "error"
	if (status === "cancelled") return "cancelled"
	if (status === "interrupted") return "interrupted"
	return "running"
}

export function playbookRunToRunRecord(run: PlaybookRun): RunViewRecord {
	return {
		id: run.id,
		kind: "playbook",
		title: run.title ?? run.playbookId,
		refId: run.playbookId,
		status: playbookRunStatusToRunStatus(run.status),
		summary: run.currentStepId ? `Current step: ${run.currentStepId}` : null,
		error: run.error,
		createdAt: run.createdAt,
		updatedAt: run.updatedAt,
	}
}

export function playbookRunEventToRunEvent(event: PlaybookRunEvent): RunViewEvent {
	return {
		id: event.id,
		runId: event.runId,
		eventType: event.eventType,
		payload: event.payload,
		createdAt: event.createdAt,
	}
}
