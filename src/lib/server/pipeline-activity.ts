import { emitActivity } from "./activity"
import { currentUserId } from "./user-context"
import type { ExecutionEvent } from "./executor"
import type { PipelineDefinition } from "$lib/types/task-pipeline"

export type PipelineActivitySource = Record<string, unknown>
export type PipelineActivityEvent = ExecutionEvent | { type: "error"; error: string }

export function emitPipelineActivity(
	runId: string,
	pipeline: PipelineDefinition,
	type: string,
	event: PipelineActivitySource = {},
) {
	emitActivity({
		type,
		scope: "pipeline",
		runId,
		pipelineId: pipeline.id,
		pipelineName: pipeline.name,
		userId: currentUserId(),
		...event,
	})
}

export function emitPipelineExecutionActivity(
	runId: string,
	pipeline: PipelineDefinition,
	event: PipelineActivityEvent,
	source: PipelineActivitySource = {},
) {
	emitPipelineActivity(runId, pipeline, "pipeline.event", { ...source, event })
	if (event.type === "node:start") {
		emitPipelineActivity(runId, pipeline, "pipeline.step.started", {
			...source,
			stepId: event.id,
			label: event.label,
		})
	} else if (event.type === "node:waiting") {
		emitPipelineActivity(runId, pipeline, "pipeline.step.waiting", {
			...source,
			stepId: event.id,
			label: event.label,
			reason: event.reason,
		})
	} else if (event.type === "node:token") {
		emitPipelineActivity(runId, pipeline, "pipeline.step.token", {
			...source,
			stepId: event.id,
			text: event.text,
		})
	} else if (event.type === "node:complete") {
		emitPipelineActivity(runId, pipeline, "pipeline.step.finished", {
			...source,
			stepId: event.id,
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "node:error") {
		emitPipelineActivity(runId, pipeline, "pipeline.step.failed", {
			...source,
			stepId: event.id,
			label: event.label,
			error: event.error,
		})
	} else if (event.type === "node:warn") {
		emitPipelineActivity(runId, pipeline, "pipeline.step.warning", {
			...source,
			stepId: event.id,
			label: event.label,
			warning: event.warning,
		})
	} else if (event.type === "magi:output") {
		emitPipelineActivity(runId, pipeline, "pipeline.magi.output", {
			...source,
			stepId: event.id,
			label: event.label,
			output: event.output,
		})
	} else if (event.type === "error") {
		emitPipelineActivity(runId, pipeline, "pipeline.error", { ...source, error: event.error })
	}
}
