import { randomUUID } from "node:crypto"
import { firstNonEmpty } from "@clara/shared"
import { encodeJson, mapTaskRun, mapTaskRunEvent, mapTaskRunStep } from "./mappers.ts"
import type { AppStatements } from "./statements"
import type {
	TaskRun,
	TaskRunEvent,
	TaskRunEventRow,
	TaskRunInput,
	TaskRunPatch,
	TaskRunRow,
	TaskRunStep,
	TaskRunStepInput,
	TaskRunStepRow,
} from "./types"

export function buildTaskRunsStore(stmts: AppStatements) {
	function createTaskRun(input: TaskRunInput, now = Date.now()): TaskRun {
		const id = input.id ?? randomUUID()
		const inputs = Object.fromEntries(
			Object.entries(input.inputs ?? {}).map(([key, value]) => [key, String(value)]),
		)
		stmts.createTaskRun.run({
			id,
			taskId: input.taskId,
			taskHash: input.taskHash ?? null,
			mode: input.mode,
			triggeringUserId: input.triggeringUserId ?? null,
			runAsUserId: input.runAsUserId,
			title: firstNonEmpty(input.title) ?? null,
			status: input.status ?? "queued",
			inputsJson: encodeJson(inputs),
			workItemId: input.workItemId ?? null,
			now,
		})
		const row = stmts.getTaskRun.get(id) as TaskRunRow
		return mapTaskRun(row)
	}

	function getTaskRun(id: string): TaskRun | null {
		const row = stmts.getTaskRun.get(id) as TaskRunRow | undefined
		return row ? mapTaskRun(row) : null
	}

	function updateTaskRun(id: string, patch: TaskRunPatch, now = Date.now()): TaskRun | null {
		const current = getTaskRun(id)
		if (!current) return null
		const next: TaskRun = {
			...current,
			taskHash: Object.hasOwn(patch, "taskHash") ? (patch.taskHash ?? null) : current.taskHash,
			title: Object.hasOwn(patch, "title") ? (firstNonEmpty(patch.title) ?? null) : current.title,
			status: patch.status ?? current.status,
			currentStepId: Object.hasOwn(patch, "currentStepId")
				? (patch.currentStepId ?? null)
				: current.currentStepId,
			outputArtifacts: patch.outputArtifacts ?? current.outputArtifacts,
			error: Object.hasOwn(patch, "error") ? (patch.error ?? null) : current.error,
			startedAt: Object.hasOwn(patch, "startedAt") ? (patch.startedAt ?? null) : current.startedAt,
			completedAt: Object.hasOwn(patch, "completedAt") ? (patch.completedAt ?? null) : current.completedAt,
			updatedAt: now,
		}
		stmts.updateTaskRun.run({
			id,
			taskHash: next.taskHash,
			title: next.title,
			status: next.status,
			currentStepId: next.currentStepId,
			outputArtifactsJson: encodeJson(next.outputArtifacts),
			error: next.error,
			startedAt: next.startedAt,
			completedAt: next.completedAt,
			now,
		})
		return getTaskRun(id)
	}

	function listTaskRuns(limit = 50): TaskRun[] {
		return (stmts.listTaskRuns.all(Math.max(1, Math.floor(limit))) as TaskRunRow[]).map(mapTaskRun)
	}

	function listActiveTaskRuns(): TaskRun[] {
		return (stmts.listActiveTaskRuns.all() as TaskRunRow[]).map(mapTaskRun)
	}

	function recoverInterruptedTaskRuns(now = Date.now()): TaskRun[] {
		const recovered = [
			...(stmts.requeueInterruptedTaskRuns.all({ now }) as TaskRunRow[]),
			...(stmts.interruptOrphanedTaskRuns.all({ now }) as TaskRunRow[]),
		].map(mapTaskRun)
		for (const run of recovered) {
			stmts.recoverInterruptedTaskRunSteps.all({ runId: run.id, now })
		}
		return recovered
	}

	function upsertTaskRunStep(input: TaskRunStepInput, now = Date.now()): TaskRunStep {
		const current = getTaskRunStep(input.runId, input.stepId)
		const has = (key: keyof TaskRunStepInput) => Object.hasOwn(input, key)
		stmts.upsertTaskRunStep.run({
			runId: input.runId,
			stepId: input.stepId,
			stepType: input.stepType,
			status: input.status ?? "pending",
			inputArtifactsJson: encodeJson(input.inputArtifacts ?? current?.inputArtifacts ?? []),
			outputArtifactsJson: encodeJson(input.outputArtifacts ?? current?.outputArtifacts ?? []),
			timeoutSeconds: has("timeoutSeconds") ? (input.timeoutSeconds ?? null) : (current?.timeoutSeconds ?? null),
			retryCount: input.retryCount ?? current?.retryCount ?? 0,
			requiresLlm: has("requiresLlm") ? (input.requiresLlm ? 1 : 0) : current?.requiresLlm ? 1 : 0,
			waitedForIdle: has("waitedForIdle") ? (input.waitedForIdle ? 1 : 0) : current?.waitedForIdle ? 1 : 0,
			resumePolicy: input.resumePolicy ?? current?.resumePolicy ?? "auto",
			idempotencyKey: has("idempotencyKey") ? (input.idempotencyKey ?? null) : (current?.idempotencyKey ?? null),
			error: has("error") ? (input.error ?? null) : (current?.error ?? null),
			startedAt: has("startedAt") ? (input.startedAt ?? null) : (current?.startedAt ?? null),
			completedAt: has("completedAt") ? (input.completedAt ?? null) : (current?.completedAt ?? null),
			now,
		})
		const row = stmts.getTaskRunStep.get(input.runId, input.stepId) as TaskRunStepRow
		return mapTaskRunStep(row)
	}

	function getTaskRunStep(runId: string, stepId: string): TaskRunStep | null {
		const row = stmts.getTaskRunStep.get(runId, stepId) as TaskRunStepRow | undefined
		return row ? mapTaskRunStep(row) : null
	}

	function listTaskRunSteps(runId: string): TaskRunStep[] {
		return (stmts.listTaskRunSteps.all(runId) as TaskRunStepRow[]).map(mapTaskRunStep)
	}

	function appendTaskRunEvent(
		runId: string,
		eventType: string,
		payload: unknown,
		stepId: string | null = null,
		now = Date.now(),
	): void {
		stmts.appendTaskRunEvent.run(runId, stepId, eventType, encodeJson(payload), now)
	}

	function listTaskRunEvents(runId: string, limit = 500): TaskRunEvent[] {
		return (stmts.listTaskRunEvents.all(runId, Math.max(1, Math.floor(limit))) as TaskRunEventRow[]).map(
			mapTaskRunEvent,
		)
	}

	return {
		createTaskRun,
		getTaskRun,
		updateTaskRun,
		listTaskRuns,
		listActiveTaskRuns,
		recoverInterruptedTaskRuns,
		upsertTaskRunStep,
		getTaskRunStep,
		listTaskRunSteps,
		appendTaskRunEvent,
		listTaskRunEvents,
	}
}
