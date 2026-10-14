import { randomUUID } from "node:crypto"
import { firstNonEmpty } from "@clara/shared"
import { encodeJson, mapPlaybookRun, mapPlaybookRunEvent, mapPlaybookRunStep } from "./mappers.ts"
import type { AppStatements } from "./statements"
import type {
	PlaybookRun,
	PlaybookRunEvent,
	PlaybookRunEventRow,
	PlaybookRunInput,
	PlaybookRunPatch,
	PlaybookRunRow,
	PlaybookRunStep,
	PlaybookRunStepInput,
	PlaybookRunStepRow,
} from "./types"

export function buildPlaybookRunsStore(stmts: AppStatements) {
	function createPlaybookRun(input: PlaybookRunInput, now = Date.now()): PlaybookRun {
		const id = input.id ?? randomUUID()
		const inputs = Object.fromEntries(
			Object.entries(input.inputs ?? {}).map(([key, value]) => [key, String(value)]),
		)
		stmts.createPlaybookRun.run({
			id,
			playbookId: input.playbookId,
			playbookHash: input.playbookHash ?? null,
			reasoningEffort: firstNonEmpty(input.reasoningEffort) ?? null,
			mode: input.mode,
			triggeringUserId: input.triggeringUserId ?? null,
			runAsUserId: input.runAsUserId,
			title: firstNonEmpty(input.title) ?? null,
			status: input.status ?? "queued",
			inputsJson: encodeJson(inputs),
			workItemId: input.workItemId ?? null,
			now,
		})
		const row = stmts.getPlaybookRun.get(id) as PlaybookRunRow
		return mapPlaybookRun(row)
	}

	function getPlaybookRun(id: string): PlaybookRun | null {
		const row = stmts.getPlaybookRun.get(id) as PlaybookRunRow | undefined
		return row ? mapPlaybookRun(row) : null
	}

	function updatePlaybookRun(id: string, patch: PlaybookRunPatch, now = Date.now()): PlaybookRun | null {
		const current = getPlaybookRun(id)
		if (!current) return null
		const next: PlaybookRun = {
			...current,
			reasoningEffort: Object.hasOwn(patch, "reasoningEffort")
				? (firstNonEmpty(patch.reasoningEffort) ?? null)
				: current.reasoningEffort,
			playbookHash: Object.hasOwn(patch, "playbookHash") ? (patch.playbookHash ?? null) : current.playbookHash,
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
		stmts.updatePlaybookRun.run({
			id,
			playbookHash: next.playbookHash,
			reasoningEffort: next.reasoningEffort,
			title: next.title,
			status: next.status,
			currentStepId: next.currentStepId,
			outputArtifactsJson: encodeJson(next.outputArtifacts),
			error: next.error,
			startedAt: next.startedAt,
			completedAt: next.completedAt,
			now,
		})
		return getPlaybookRun(id)
	}

	function listPlaybookRuns(limit = 50): PlaybookRun[] {
		return (stmts.listPlaybookRuns.all(Math.max(1, Math.floor(limit))) as PlaybookRunRow[]).map(mapPlaybookRun)
	}

	function listActivePlaybookRuns(): PlaybookRun[] {
		return (stmts.listActivePlaybookRuns.all() as PlaybookRunRow[]).map(mapPlaybookRun)
	}

	function recoverInterruptedPlaybookRuns(now = Date.now()): PlaybookRun[] {
		const recovered = [
			...(stmts.requeueInterruptedPlaybookRuns.all({ now }) as PlaybookRunRow[]),
			...(stmts.interruptOrphanedPlaybookRuns.all({ now }) as PlaybookRunRow[]),
		].map(mapPlaybookRun)
		for (const run of recovered) {
			stmts.recoverInterruptedPlaybookRunSteps.all({ runId: run.id, now })
		}
		return recovered
	}

	function upsertPlaybookRunStep(input: PlaybookRunStepInput, now = Date.now()): PlaybookRunStep {
		const current = getPlaybookRunStep(input.runId, input.stepId)
		const has = (key: keyof PlaybookRunStepInput) => Object.hasOwn(input, key)
		stmts.upsertPlaybookRunStep.run({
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
		const row = stmts.getPlaybookRunStep.get(input.runId, input.stepId) as PlaybookRunStepRow
		return mapPlaybookRunStep(row)
	}

	function getPlaybookRunStep(runId: string, stepId: string): PlaybookRunStep | null {
		const row = stmts.getPlaybookRunStep.get(runId, stepId) as PlaybookRunStepRow | undefined
		return row ? mapPlaybookRunStep(row) : null
	}

	function listPlaybookRunSteps(runId: string): PlaybookRunStep[] {
		return (stmts.listPlaybookRunSteps.all(runId) as PlaybookRunStepRow[]).map(mapPlaybookRunStep)
	}

	function appendPlaybookRunEvent(
		runId: string,
		eventType: string,
		payload: unknown,
		stepId: string | null = null,
		now = Date.now(),
	): void {
		stmts.appendPlaybookRunEvent.run(runId, stepId, eventType, encodeJson(payload), now)
	}

	function listPlaybookRunEvents(runId: string, limit = 500): PlaybookRunEvent[] {
		return (stmts.listPlaybookRunEvents.all(runId, Math.max(1, Math.floor(limit))) as PlaybookRunEventRow[]).map(
			mapPlaybookRunEvent,
		)
	}

	return {
		createPlaybookRun,
		getPlaybookRun,
		updatePlaybookRun,
		listPlaybookRuns,
		listActivePlaybookRuns,
		recoverInterruptedPlaybookRuns,
		upsertPlaybookRunStep,
		getPlaybookRunStep,
		listPlaybookRunSteps,
		appendPlaybookRunEvent,
		listPlaybookRunEvents,
	}
}
