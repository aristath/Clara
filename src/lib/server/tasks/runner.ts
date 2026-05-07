import type { TaskDefinition } from "$lib/types/task"
import { executeTask, taskToExecutionTarget } from "./executor"
import type { ExecutionStep } from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import type { RunLogger } from "./logs"
import { emitToRun, finishRun } from "./run-registry"
import { appendRunEvent, finishRunRecord } from "../observability/run-history"
import { emitTaskActivity, emitTaskExecutionActivity } from "./activity"
import { getAppHandle, type TaskRunStatus, type TaskRunStepInput, type TaskRunStepStatus } from "../app-db"
import type { RunMode } from "$lib/run-mode"

export interface PumpRunOptions {
	runMode?: RunMode
	historyId?: string
	initialOutputs?: Record<string, string>
	durableTaskRunId?: string
	onFinished?: () => void
}

interface StepMetadata {
	stepType: string
	timeoutSeconds: number | null
	requiresLlm: boolean
}

function stepRequiresLlm(step: ExecutionStep): boolean {
	return step.type === "prompt" || step.type === "magi" || step.type === "condition" || step.type === "until"
}

function collectStepMetadata(task: TaskDefinition): Map<string, StepMetadata> {
	const metadata = new Map<string, StepMetadata>()
	const target = taskToExecutionTarget(task)
	const walk = (steps: ExecutionStep[]) => {
		for (const step of steps) {
			metadata.set(step.id, {
				stepType: step.type,
				timeoutSeconds: step.timeout ?? null,
				requiresLlm: stepRequiresLlm(step),
			})
			if (step.type === "condition") {
				walk(step.yes)
				walk(step.no)
			} else if (step.type === "loop" || step.type === "until") {
				walk(step.body)
			}
		}
	}
	walk(target.steps)
	return metadata
}

export async function pumpRun(
	id: string,
	task: TaskDefinition,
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
	let stepMetadata = new Map<string, StepMetadata>()
	if (taskRunId) {
		try {
			stepMetadata = collectStepMetadata(task)
		} catch (err) {
			console.warn(`Could not collect step metadata for run ${taskRunId}:`, err)
		}
	}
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
	const upsertTaskRunStep = (
		stepId: string,
		status: TaskRunStepStatus,
		patch: {
			requiresLlm?: boolean
			waitedForIdle?: boolean
			error?: string | null
			startedAt?: number | null
			completedAt?: number | null
		} = {},
	) => {
		if (!app || !taskRunId) return
		const metadata = stepMetadata.get(stepId)
		const input: TaskRunStepInput = {
			runId: taskRunId,
			stepId,
			stepType: metadata?.stepType ?? "unknown",
			status,
			timeoutSeconds: metadata?.timeoutSeconds ?? null,
			requiresLlm: patch.requiresLlm ?? metadata?.requiresLlm ?? false,
		}
		if (Object.hasOwn(patch, "waitedForIdle")) input.waitedForIdle = patch.waitedForIdle
		if (Object.hasOwn(patch, "error")) input.error = patch.error
		if (Object.hasOwn(patch, "startedAt")) input.startedAt = patch.startedAt
		if (Object.hasOwn(patch, "completedAt")) input.completedAt = patch.completedAt
		app.upsertTaskRunStep(input)
	}
	const finishTaskRun = (finalStatus: TaskRunStatus, error: string | null = null) => {
		updateTaskRun({
			status: finalStatus,
			currentStepId: null,
			completedAt: Date.now(),
			error,
		})
	}
	emitTaskActivity(activityRunId, task, "task.started", { mode: runMode })
	updateTaskRun({ status: "running", startedAt: Date.now() })
	appendTaskRunEvent("run_start", { taskId: task.id, mode: runMode })
	try {
		for await (const event of executeTask(task, settings, entry.abort.signal, logger, initialOutputs, runMode)) {
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToRun(id, event)
			emitTaskExecutionActivity(activityRunId, task, event)
			if (historyId) appendRunEvent(historyId, event.type, event)
			appendTaskRunEvent(event.type, event, "id" in event && typeof event.id === "string" ? event.id : null)
			if (event.type === "node:start") {
				updateTaskRun({ status: "running", currentStepId: event.id })
				upsertTaskRunStep(event.id, "running", { startedAt: Date.now(), completedAt: null, error: null })
			}
			if (event.type === "node:waiting") {
				updateTaskRun({ status: "waiting", currentStepId: event.id })
				upsertTaskRunStep(event.id, "waiting", { requiresLlm: true, waitedForIdle: true })
			}
			if (event.type === "node:complete") {
				updateTaskRun({ status: "running", currentStepId: null })
				upsertTaskRunStep(event.id, "succeeded", { completedAt: Date.now(), error: null })
			}
			if (event.type === "node:skip") {
				upsertTaskRunStep(event.id, "skipped", { completedAt: Date.now(), error: null })
			}
			if (event.type === "node:error") {
				if (!firstNodeError) firstNodeError = `Step "${event.label}" failed: ${event.error}`
				upsertTaskRunStep(event.id, "failed", { completedAt: Date.now(), error: event.error })
			}
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishRun(id, status)
		if (historyId) finishRunRecord(historyId, status, task.name, firstNodeError)
		finishTaskRun(status === "done" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed", firstNodeError)
		appendTaskRunEvent("run_end", { status, error: firstNodeError })
		emitTaskActivity(activityRunId, task, "task.finished", { status })
	} catch (err: any) {
		status = "error"
		const ev = { type: "error" as const, error: err.message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToRun(id, ev)
		emitTaskExecutionActivity(activityRunId, task, ev)
		if (historyId) appendRunEvent(historyId, "error", ev)
		finishRun(id, "error")
		if (historyId) finishRunRecord(historyId, "error", task.name, err.message)
		finishTaskRun("failed", err.message)
		appendTaskRunEvent("run_error", ev)
		emitTaskActivity(activityRunId, task, "task.failed", { error: err.message })
	} finally {
		await logger.finish(status)
		try { onFinished?.() } catch (err) {
			console.error("Run completion callback failed:", err)
		}
	}
	return status
}
