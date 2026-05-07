import type { TaskRun, TaskRunEvent, TaskRunStatus } from "../core/app-db"
import type { DurableRunEvent, DurableRunRecord, DurableRunStatus } from "./run-history"

export function taskRunStatusToRunStatus(status: TaskRunStatus): DurableRunStatus {
	if (status === "succeeded") return "done"
	if (status === "failed") return "error"
	if (status === "cancelled") return "cancelled"
	if (status === "interrupted") return "interrupted"
	return "running"
}

export function taskRunToRunRecord(run: TaskRun): DurableRunRecord {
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

export function taskRunEventToRunEvent(event: TaskRunEvent): DurableRunEvent {
	return {
		id: event.id,
		runId: event.runId,
		eventType: event.eventType,
		payload: event.payload,
		createdAt: event.createdAt,
	}
}
