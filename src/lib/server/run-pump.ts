import type { PipelineDefinition, TaskDefinition } from "$lib/types/task-pipeline"
import { executePipeline } from "./pipeline-executor"
import type { Settings } from "./settings"
import type { RunLogger } from "./run-log"
import { emitToRun, finishRun } from "./run-registry"
import { appendRunEvent, finishRunRecord } from "./run-history"
import { emitPipelineActivity, emitPipelineExecutionActivity } from "./pipeline-activity"
import { getAppHandle, type TaskRunStatus } from "./app-db"
import type { RunMode } from "$lib/run-mode"

export interface PumpRunOptions {
	runMode?: RunMode
	historyId?: string
	initialOutputs?: Record<string, string>
	durableTaskRunId?: string
	onFinished?: () => void
}

export async function pumpRun(
	id: string,
	pipeline: PipelineDefinition,
	tasks: TaskDefinition[],
	settings: Settings,
	entry: { abort: AbortController },
	logger: RunLogger,
	write: (line: string) => void,
	options: PumpRunOptions = {},
): Promise<"done" | "error" | "cancelled"> {
	const {
		runMode = "balanced",
		historyId,
		initialOutputs,
		durableTaskRunId,
		onFinished,
	} = options
	let status: "done" | "error" | "cancelled" = "done"
	let firstNodeError: string | null = null
	let writeFailed = false
	const activityRunId = durableTaskRunId ?? historyId ?? id
	const app = durableTaskRunId ? getAppHandle() : null
	const taskRunId = durableTaskRunId && app?.getTaskRun(durableTaskRunId) ? durableTaskRunId : null
	const safeWrite = (line: string) => {
		if (writeFailed) return
		try { write(line) } catch { writeFailed = true }
	}
	const updateTaskRun = (patch: Parameters<ReturnType<typeof getAppHandle>["updateTaskRun"]>[1]) => {
		if (app && taskRunId) app.updateTaskRun(taskRunId, patch)
	}
	const appendTaskRunEvent = (eventType: string, payload: unknown, stepId: string | null = null) => {
		if (app && taskRunId) app.appendTaskRunEvent(taskRunId, eventType, payload, stepId)
	}
	const finishTaskRun = (finalStatus: TaskRunStatus, error: string | null = null) => {
		updateTaskRun({
			status: finalStatus,
			currentStepId: null,
			completedAt: Date.now(),
			error,
		})
	}
	emitPipelineActivity(activityRunId, pipeline, "pipeline.started", { mode: runMode })
	updateTaskRun({ status: "running", startedAt: Date.now() })
	appendTaskRunEvent("run_start", { pipelineId: pipeline.id, mode: runMode })
	try {
		for await (const event of executePipeline(pipeline, tasks, settings, entry.abort.signal, logger, initialOutputs, runMode)) {
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToRun(id, event)
			emitPipelineExecutionActivity(activityRunId, pipeline, event)
			if (historyId) appendRunEvent(historyId, event.type, event)
			appendTaskRunEvent(event.type, event, "id" in event && typeof event.id === "string" ? event.id : null)
			if (event.type === "node:start") updateTaskRun({ status: "running", currentStepId: event.id })
			if (event.type === "node:waiting") updateTaskRun({ status: "waiting", currentStepId: event.id })
			if (event.type === "node:complete") updateTaskRun({ status: "running", currentStepId: null })
			if (event.type === "node:error" && !firstNodeError) firstNodeError = event.error
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishRun(id, status)
		if (historyId) finishRunRecord(historyId, status, pipeline.name, firstNodeError)
		finishTaskRun(status === "done" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed", firstNodeError)
		appendTaskRunEvent("run_end", { status, error: firstNodeError })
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
		finishTaskRun("failed", err.message)
		appendTaskRunEvent("run_error", ev)
		emitPipelineActivity(activityRunId, pipeline, "pipeline.failed", { error: err.message })
	} finally {
		await logger.finish(status)
		try { onFinished?.() } catch (err) {
			console.error("Run completion callback failed:", err)
		}
	}
	return status
}
