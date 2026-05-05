import type { PipelineDefinition, TaskDefinition } from "$lib/types/task-pipeline"
import { executePipeline } from "./pipeline-executor"
import type { Settings } from "./settings"
import type { RunLogger } from "./run-log"
import { emitToRun, finishRun } from "./run-registry"
import { appendRunEvent, finishRunRecord } from "./run-history"
import { emitPipelineActivity, emitPipelineExecutionActivity } from "./pipeline-activity"
import { beginRuntimeWork } from "./runtime-busy"
import { wakeScheduler } from "./scheduler"
import type { RunMode } from "$lib/run-mode"

export async function pumpRun(
	id: string,
	pipeline: PipelineDefinition,
	tasks: TaskDefinition[],
	settings: Settings,
	entry: { abort: AbortController },
	logger: RunLogger,
	write: (line: string) => void,
	runMode: RunMode = "balanced",
	historyId?: string,
	initialOutputs?: Record<string, string>,
): Promise<"done" | "error" | "cancelled"> {
	let status: "done" | "error" | "cancelled" = "done"
	let firstNodeError: string | null = null
	let writeFailed = false
	const activityRunId = historyId ?? id
	const finishRuntimeWork = beginRuntimeWork("pipeline", activityRunId)
	const safeWrite = (line: string) => {
		if (writeFailed) return
		try { write(line) } catch { writeFailed = true }
	}
	emitPipelineActivity(activityRunId, pipeline, "pipeline.started", { mode: runMode })
	try {
		for await (const event of executePipeline(pipeline, tasks, settings, entry.abort.signal, logger, initialOutputs, runMode)) {
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToRun(id, event)
			emitPipelineExecutionActivity(activityRunId, pipeline, event)
			if (historyId) appendRunEvent(historyId, event.type, event)
			if (event.type === "node:error" && !firstNodeError) firstNodeError = event.error
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishRun(id, status)
		if (historyId) finishRunRecord(historyId, status, pipeline.name, firstNodeError)
		emitPipelineActivity(activityRunId, pipeline, "pipeline.finished", { status })
	} catch (err: any) {
		status = "error"
		const ev = { type: "error" as const, error: err.message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToRun(id, ev)
		emitPipelineExecutionActivity(activityRunId, pipeline, ev)
		if (historyId) appendRunEvent(historyId, "error", ev)
		finishRun(id, "error")
		if (historyId) finishRunRecord(historyId, "error", pipeline.name, err.message)
		emitPipelineActivity(activityRunId, pipeline, "pipeline.failed", { error: err.message })
	} finally {
		logger.finish(status)
		finishRuntimeWork()
		wakeScheduler()
	}
	return status
}
