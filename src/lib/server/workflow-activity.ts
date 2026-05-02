import { emitActivity } from "./activity"
import { currentUserId } from "./user-context"
import type { ExecutionEvent } from "./executor"
import type { Workflow } from "$lib/types/workflow"

export type WorkflowActivitySource = Record<string, unknown>
export type WorkflowActivityEvent = ExecutionEvent | { type: "error"; error: string }

export function emitWorkflowActivity(
	runId: string,
	workflow: Workflow,
	type: string,
	event: WorkflowActivitySource = {},
) {
	emitActivity({
		type,
		scope: "workflow",
		runId,
		workflowId: workflow.id,
		workflowName: workflow.name,
		userId: currentUserId(),
		...event,
	})
}

export function emitWorkflowExecutionActivity(
	runId: string,
	workflow: Workflow,
	event: WorkflowActivityEvent,
	source: WorkflowActivitySource = {},
) {
	emitWorkflowActivity(runId, workflow, "workflow.event", { ...source, event })
	if (event.type === "node:start") {
		emitWorkflowActivity(runId, workflow, "workflow.step.started", {
			...source,
			stepId: event.id,
			label: event.label,
		})
	} else if (event.type === "node:token") {
		emitWorkflowActivity(runId, workflow, "workflow.step.token", {
			...source,
			stepId: event.id,
			text: event.text,
		})
	} else if (event.type === "node:complete") {
		emitWorkflowActivity(runId, workflow, "workflow.step.finished", {
			...source,
			stepId: event.id,
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "node:error") {
		emitWorkflowActivity(runId, workflow, "workflow.step.failed", {
			...source,
			stepId: event.id,
			label: event.label,
			error: event.error,
		})
	} else if (event.type === "node:warn") {
		emitWorkflowActivity(runId, workflow, "workflow.step.warning", {
			...source,
			stepId: event.id,
			label: event.label,
			warning: event.warning,
		})
	} else if (event.type === "magi:output") {
		emitWorkflowActivity(runId, workflow, "workflow.magi.output", {
			...source,
			stepId: event.id,
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "error") {
		emitWorkflowActivity(runId, workflow, "workflow.error", { ...source, error: event.error })
	}
}
