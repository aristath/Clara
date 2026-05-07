import type { TaskRun, TaskRunEvent, TaskRunStatus } from "../core/app-db"

export type RunViewKind = "chat" | "task"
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

export function taskRunStatusToRunStatus(status: TaskRunStatus): RunViewStatus {
	if (status === "succeeded") return "done"
	if (status === "failed") return "error"
	if (status === "cancelled") return "cancelled"
	if (status === "interrupted") return "interrupted"
	return "running"
}

export function taskRunToRunRecord(run: TaskRun): RunViewRecord {
	return {
		id: run.id,
		kind: "task",
		title: run.title ?? run.taskId,
		refId: run.taskId,
		status: taskRunStatusToRunStatus(run.status),
		summary: run.currentStepId ? `Current step: ${run.currentStepId}` : null,
		error: run.error,
		createdAt: run.createdAt,
		updatedAt: run.updatedAt,
	}
}

export function taskRunEventToRunEvent(event: TaskRunEvent): RunViewEvent {
	return {
		id: event.id,
		runId: event.runId,
		eventType: event.eventType,
		payload: event.payload,
		createdAt: event.createdAt,
	}
}
