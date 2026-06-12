import type { TaskDefinition } from "$lib/types/task"
import { executeTask, taskToExecutionTarget } from "./executor"
import type { ExecutionStep, TaskExecutionResumeState } from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import type { RunLogger } from "../observability/run-logs"
import { emitToLiveRunStream, finishLiveRunStream } from "./live-run-streams"
import { emitTaskActivity, emitTaskExecutionActivity } from "./activity"
import {
	getAppHandle,
	type AppHandle,
	type TaskRun,
	type TaskRunStatus,
	type TaskRunStepInput,
	type TaskRunStepStatus,
} from "../core/app-db"
import { errorMessage, type RunMode } from "@clara/shared"

export interface PumpRunOptions {
	runMode?: RunMode
	initialOutputs?: Record<string, string>
	durableTaskRunId: string
	agentWorkOwned?: boolean
	ignoreAgentIdle?: boolean
	onFinished?: () => void
}

interface StepMetadata {
	stepType: string
	timeoutSeconds: number | null
	requiresLlm: boolean
	resumePolicy: "auto" | "idempotent" | "non_resumable"
	idempotencyKey: string | null
}

function eventStepKey(event: { id?: string; loopPath?: string }): string | null {
	if (typeof event.id !== "string") return null
	return event.loopPath ? `${event.loopPath}/${event.id}` : event.id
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
				resumePolicy: step.resumePolicy ?? "auto",
				idempotencyKey: step.idempotencyKey ?? null,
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

function baseStepId(stepId: string): string {
	return stepId.split("/").at(-1) ?? stepId
}

function assertInterruptedStepsCanResume(app: AppHandle, runId: string, metadata: Map<string, StepMetadata>): void {
	for (const step of app.listTaskRunSteps(runId)) {
		if (step.status !== "interrupted") continue
		const policy = metadata.get(baseStepId(step.stepId))?.resumePolicy ?? step.resumePolicy
		if (policy === "non_resumable") {
			throw new Error(
				`Cannot resume task run ${runId}: interrupted step "${step.stepId}" is marked non_resumable`,
			)
		}
	}
}

function collectResumeOutputs(app: AppHandle, runId: string): TaskExecutionResumeState | undefined {
	const completedStepIds = new Set(
		app
			.listTaskRunSteps(runId)
			.filter((step) => step.status === "succeeded")
			.map((step) => step.stepId),
	)
	if (completedStepIds.size === 0) return undefined

	const completedOutputs = new Map<string, string>()
	const events = app.listTaskRunEvents(runId, 1_000_000)
	const missingOutputStepIds = new Set(completedStepIds)
	for (const event of events) {
		if (event.eventType !== "node:complete") continue
		if (!event.stepId || !completedStepIds.has(event.stepId)) continue
		const payload = event.payload as { output?: unknown }
		if (typeof payload.output === "string") {
			completedOutputs.set(event.stepId, payload.output)
			missingOutputStepIds.delete(event.stepId)
		}
	}
	if (missingOutputStepIds.size > 0) {
		const [stepId] = missingOutputStepIds
		throw new Error(`Cannot resume task run ${runId}: completed step "${stepId}" has no durable output event`)
	}

	return completedOutputs.size > 0 ? { completedOutputs } : undefined
}

export async function pumpRun(
	id: string,
	task: TaskDefinition,
	settings: Settings,
	entry: { abort: AbortController },
	logger: RunLogger,
	write: (line: string) => void,
	options: PumpRunOptions,
): Promise<"done" | "error" | "cancelled"> {
	const {
		runMode = "balanced",
		initialOutputs,
		durableTaskRunId,
		agentWorkOwned = false,
		ignoreAgentIdle = false,
		onFinished,
	} = options
	let status: "done" | "error" | "cancelled" = "done"
	let firstNodeError: string | null = null
	let writeFailed = false
	const activityRunId = durableTaskRunId
	const app = getAppHandle()
	const taskRun: TaskRun | null = app.getTaskRun(durableTaskRunId)
	const taskRunId = taskRun?.id ?? null
	let stepMetadata = new Map<string, StepMetadata>()
	try {
		stepMetadata = collectStepMetadata(task)
	} catch (err) {
		console.warn(`Could not collect step metadata for run ${durableTaskRunId}:`, err)
	}
	const safeWrite = (line: string) => {
		if (writeFailed) return
		try {
			write(line)
		} catch {
			writeFailed = true
		}
	}
	const updateTaskRun = (patch: Parameters<ReturnType<typeof getAppHandle>["updateTaskRun"]>[1]) => {
		if (taskRunId) app.updateTaskRun(taskRunId, patch)
	}
	const appendTaskRunEvent = (eventType: string, payload: unknown, stepId: string | null = null) => {
		if (taskRunId) app.appendTaskRunEvent(taskRunId, eventType, payload, stepId)
	}
	const upsertTaskRunStep = (
		stepId: string,
		baseStepId: string,
		status: TaskRunStepStatus,
		patch: {
			requiresLlm?: boolean
			waitedForIdle?: boolean
			error?: string | null
			startedAt?: number | null
			completedAt?: number | null
		} = {},
	) => {
		if (!taskRunId) return
		const metadata = stepMetadata.get(baseStepId)
		const input: TaskRunStepInput = {
			runId: taskRunId,
			stepId,
			stepType: metadata?.stepType ?? "unknown",
			status,
			timeoutSeconds: metadata?.timeoutSeconds ?? null,
			requiresLlm: patch.requiresLlm ?? metadata?.requiresLlm ?? false,
			resumePolicy: metadata?.resumePolicy ?? "auto",
			idempotencyKey: metadata?.idempotencyKey ?? null,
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
	if (!taskRunId) {
		status = "error"
		const message = `Cannot start task run ${durableTaskRunId}: durable task run record does not exist`
		const ev = { type: "error" as const, error: message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToLiveRunStream(id, ev)
		emitTaskExecutionActivity(activityRunId, task, ev)
		finishLiveRunStream(id, "error")
		emitTaskActivity(activityRunId, task, "task.failed", { error: message })
		await logger.finish(status)
		try {
			onFinished?.()
		} catch (err) {
			console.error("Run completion callback failed:", err)
		}
		return status
	}
	updateTaskRun({ status: "running", startedAt: taskRun?.startedAt ?? Date.now(), completedAt: null })
	try {
		assertInterruptedStepsCanResume(app, taskRunId, stepMetadata)
		const resume = collectResumeOutputs(app, taskRunId)
		appendTaskRunEvent("run_start", {
			taskId: task.id,
			mode: runMode,
			resumed: Boolean(resume),
			resumeStepCount: resume?.completedOutputs.size ?? 0,
		})
		for await (const event of executeTask(
			task,
			settings,
			entry.abort.signal,
			logger,
			initialOutputs,
			runMode,
			resume,
			{ agentWorkOwned, ignoreAgentIdle, runId: durableTaskRunId },
		)) {
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToLiveRunStream(id, event)
			emitTaskExecutionActivity(activityRunId, task, event)
			const stepKey = "id" in event ? eventStepKey(event) : null
			if (event.type !== "node:token") appendTaskRunEvent(event.type, event, stepKey)
			if (event.type === "node:start") {
				updateTaskRun({ status: "running", currentStepId: stepKey })
				if (stepKey)
					upsertTaskRunStep(stepKey, event.id, "running", {
						startedAt: Date.now(),
						completedAt: null,
						error: null,
					})
			}
			if (event.type === "node:waiting") {
				updateTaskRun({ status: "waiting", currentStepId: stepKey })
				if (stepKey) upsertTaskRunStep(stepKey, event.id, "waiting", { requiresLlm: true, waitedForIdle: true })
			}
			if (event.type === "node:complete") {
				updateTaskRun({ status: "running", currentStepId: null })
				if (stepKey) upsertTaskRunStep(stepKey, event.id, "succeeded", { completedAt: Date.now(), error: null })
			}
			if (event.type === "node:skip") {
				if (stepKey) upsertTaskRunStep(stepKey, event.id, "skipped", { completedAt: Date.now(), error: null })
			}
			if (event.type === "node:error") {
				firstNodeError ??= `Step "${event.label}" failed: ${event.error}`
				if (stepKey)
					upsertTaskRunStep(stepKey, event.id, "failed", { completedAt: Date.now(), error: event.error })
			}
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishLiveRunStream(id, status)
		finishTaskRun(status === "done" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed", firstNodeError)
		appendTaskRunEvent("run_end", { status, error: firstNodeError })
		emitTaskActivity(activityRunId, task, "task.finished", { status })
	} catch (err: unknown) {
		status = "error"
		const message = errorMessage(err)
		const ev = { type: "error" as const, error: message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToLiveRunStream(id, ev)
		emitTaskExecutionActivity(activityRunId, task, ev)
		finishLiveRunStream(id, "error")
		finishTaskRun("failed", message)
		appendTaskRunEvent("run_error", ev)
		emitTaskActivity(activityRunId, task, "task.failed", { error: message })
	} finally {
		await logger.finish(status)
		try {
			onFinished?.()
		} catch (err) {
			console.error("Run completion callback failed:", err)
		}
	}
	return status
}
