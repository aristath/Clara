import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import type { ExecutionEvent } from "./execution-engine"
import type { TaskDefinition } from "$lib/types/task"

export type TaskActivitySource = Record<string, unknown>
export type TaskActivityEvent = ExecutionEvent | { type: "error"; error: string }

function eventStepKey(event: { id: string; loopPath?: string }): string {
	return event.loopPath ? `${event.loopPath}/${event.id}` : event.id
}

export function emitTaskActivity(
	runId: string,
	task: TaskDefinition,
	type: string,
	event: TaskActivitySource = {},
) {
	emitActivity({
		type,
		scope: "task",
		runId,
		taskId: task.id,
		taskName: task.name,
		userId: currentUserId(),
		...event,
	})
}

export function emitTaskExecutionActivity(
	runId: string,
	task: TaskDefinition,
	event: TaskActivityEvent,
	source: TaskActivitySource = {},
) {
	emitTaskActivity(runId, task, "task.event", { ...source, event })
	if (event.type === "node:start") {
		emitTaskActivity(runId, task, "task.step.started", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			paramsSummary: event.summary,
		})
	} else if (event.type === "node:waiting") {
		emitTaskActivity(runId, task, "task.step.waiting", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			reason: event.reason,
		})
	} else if (event.type === "node:token") {
		emitTaskActivity(runId, task, "task.step.token", {
			...source,
			stepId: eventStepKey(event),
			text: event.text,
		})
	} else if (event.type === "node:complete") {
		emitTaskActivity(runId, task, "task.step.finished", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "node:error") {
		emitTaskActivity(runId, task, "task.step.failed", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			error: event.error,
		})
	} else if (event.type === "node:warn") {
		emitTaskActivity(runId, task, "task.step.warning", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			warning: event.warning,
		})
	} else if (event.type === "magi:output") {
		emitTaskActivity(runId, task, "task.magi.output", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "cancelled") {
		emitTaskActivity(runId, task, "task.cancelled", source)
	} else if (event.type === "error") {
		emitTaskActivity(runId, task, "task.error", { ...source, error: event.error })
	}
}
