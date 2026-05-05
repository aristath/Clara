import type { Workflow } from "$lib/types/workflow"
import { executeWorkflow } from "./executor"
import type { Settings } from "./settings"
import type { RunLogger } from "./run-log"
import { emitToRun, finishRun } from "./run-registry"
import { appendRunEvent, finishRunRecord } from "./run-history"
import { emitWorkflowActivity, emitWorkflowExecutionActivity } from "./workflow-activity"
import { beginRuntimeWork } from "./runtime-busy"
import { wakeWorkflowScheduler } from "./scheduler"
import type { RunMode } from "$lib/run-mode"

export async function pumpRun(
	id: string,
	workflow: Workflow,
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
	const finishRuntimeWork = beginRuntimeWork("workflow", activityRunId)
	const safeWrite = (line: string) => {
		if (writeFailed) return
		try { write(line) } catch { writeFailed = true }
	}
	emitWorkflowActivity(activityRunId, workflow, "workflow.started", { mode: runMode })
	try {
		for await (const event of executeWorkflow(workflow, settings, entry.abort.signal, logger, initialOutputs, runMode)) {
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToRun(id, event)
			emitWorkflowExecutionActivity(activityRunId, workflow, event)
			if (historyId) appendRunEvent(historyId, event.type, event)
			if (event.type === "node:error" && !firstNodeError) firstNodeError = event.error
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishRun(id, status)
		if (historyId) finishRunRecord(historyId, status, workflow.name, firstNodeError)
		emitWorkflowActivity(activityRunId, workflow, "workflow.finished", { status })
	} catch (err: any) {
		status = "error"
		const ev = { type: "error" as const, error: err.message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToRun(id, ev)
		emitWorkflowExecutionActivity(activityRunId, workflow, ev)
		if (historyId) appendRunEvent(historyId, "error", ev)
		finishRun(id, "error")
		if (historyId) finishRunRecord(historyId, "error", workflow.name, err.message)
		emitWorkflowActivity(activityRunId, workflow, "workflow.failed", { error: err.message })
	} finally {
		logger.finish(status)
		finishRuntimeWork()
		wakeWorkflowScheduler()
	}
	return status
}
