import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import type { ExecutionEvent } from "./execution-engine"
import type { PlaybookDefinition } from "$lib/types/playbook"

export type PlaybookActivitySource = Record<string, unknown>
export type PlaybookActivityEvent = ExecutionEvent | { type: "error"; error: string }

function eventStepKey(event: { id: string; loopPath?: string }): string {
	return event.loopPath ? `${event.loopPath}/${event.id}` : event.id
}

export function emitPlaybookActivity(
	runId: string,
	playbook: PlaybookDefinition,
	type: string,
	event: PlaybookActivitySource = {},
) {
	void emitActivity({
		type,
		scope: "playbook",
		runId,
		playbookId: playbook.id,
		playbookName: playbook.name,
		userId: currentUserId(),
		...event,
	})
}

export function emitPlaybookExecutionActivity(
	runId: string,
	playbook: PlaybookDefinition,
	event: PlaybookActivityEvent,
	source: PlaybookActivitySource = {},
) {
	emitPlaybookActivity(runId, playbook, "playbook.event", { ...source, event })
	if (event.type === "node:start") {
		emitPlaybookActivity(runId, playbook, "playbook.step.started", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			paramsSummary: event.summary,
		})
	} else if (event.type === "node:waiting") {
		emitPlaybookActivity(runId, playbook, "playbook.step.waiting", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			reason: event.reason,
		})
	} else if (event.type === "node:token") {
		emitPlaybookActivity(runId, playbook, "playbook.step.token", {
			...source,
			stepId: eventStepKey(event),
			text: event.text,
		})
	} else if (event.type === "node:complete") {
		emitPlaybookActivity(runId, playbook, "playbook.step.finished", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "node:error") {
		emitPlaybookActivity(runId, playbook, "playbook.step.failed", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			error: event.error,
		})
	} else if (event.type === "node:warn") {
		emitPlaybookActivity(runId, playbook, "playbook.step.warning", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			warning: event.warning,
		})
	} else if (event.type === "magi:output") {
		emitPlaybookActivity(runId, playbook, "playbook.magi.output", {
			...source,
			stepId: eventStepKey(event),
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "cancelled") {
		emitPlaybookActivity(runId, playbook, "playbook.cancelled", source)
	} else if (event.type === "error") {
		emitPlaybookActivity(runId, playbook, "playbook.error", { ...source, error: event.error })
	}
}
