import { isInnerProfile } from "@clara/shared"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import type { ToolPermissionScope } from "../tools/permissions"
import { persistPlaybookChange } from "./runtime-files/files"
import { RuntimeShutdownError } from "../core/shutdown"
import type { PlaybookInputs } from "@clara/shared"
import { serializePlaybookInputs } from "./input-values.ts"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { executePlaybook, playbookToExecutionTarget } from "./executor"
import type { ExecutionStep, PlaybookExecutionResumeState } from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import { emitToLiveRunStream, finishLiveRunStream } from "./live-run-streams"
import { emitPlaybookActivity, emitPlaybookExecutionActivity } from "./activity"
import {
	getAppHandle,
	type AppHandle,
	type PlaybookRun,
	type PlaybookRunStatus,
	type PlaybookRunStepInput,
	type PlaybookRunStepStatus,
} from "../core/app-store"
import { errorMessage, resolveReasoningEffort } from "@clara/shared"

export interface PumpRunOptions {
	toolPermissionScope?: ToolPermissionScope
	playbookStack?: string[]
	reasoningEffort?: string | null
	initialOutputs?: PlaybookInputs
	durablePlaybookRunId: string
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

function collectStepMetadata(playbook: PlaybookDefinition): Map<string, StepMetadata> {
	const metadata = new Map<string, StepMetadata>()
	const target = playbookToExecutionTarget(playbook)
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
	for (const step of app.listPlaybookRunSteps(runId)) {
		if (step.status !== "interrupted") continue
		const policy = metadata.get(baseStepId(step.stepId))?.resumePolicy ?? step.resumePolicy
		if (
			policy === "non_resumable" ||
			((metadata.get(baseStepId(step.stepId))?.stepType ?? step.stepType) === "shell" && policy !== "idempotent")
		) {
			throw new Error(
				`Cannot resume playbook run ${runId}: interrupted step "${step.stepId}" ${policy === "non_resumable" ? "is marked non_resumable" : "has no confirmed result and is not explicitly idempotent; inspect its outcome before resuming"}`,
			)
		}
	}
}

function collectResumeOutputs(app: AppHandle, runId: string): PlaybookExecutionResumeState | undefined {
	const steps = app.listPlaybookRunSteps(runId)
	const interruptedSteps = new Set(steps.filter((step) => step.status === "interrupted").map((step) => step.stepId))
	const completedStepIds = new Set(steps.filter((step) => step.status === "succeeded").map((step) => step.stepId))
	if (completedStepIds.size === 0 && interruptedSteps.size === 0) return undefined

	const completedOutputs = new Map<string, string>()
	const missingOutputStepIds = new Set(completedStepIds)
	for (const stepId of completedStepIds) {
		const output = app.getPlaybookStepOutput(runId, stepId)
		if (output !== null) {
			completedOutputs.set(stepId, output)
			missingOutputStepIds.delete(stepId)
		}
	}

	if (missingOutputStepIds.size > 0) {
		const [stepId] = missingOutputStepIds
		throw new Error(`Cannot resume playbook run ${runId}: completed step "${stepId}" has no durable output event`)
	}

	return { completedOutputs, interruptedSteps }
}

export async function pumpRun(
	id: string,
	playbook: PlaybookDefinition,
	settings: Settings,
	entry: { abort: AbortController },
	write: (line: string) => void,
	options: PumpRunOptions,
): Promise<"done" | "error" | "cancelled"> {
	const {
		reasoningEffort: requestedReasoningEffort,
		initialOutputs,
		durablePlaybookRunId,
		agentWorkOwned = false,
		ignoreAgentIdle = false,
		onFinished,
	} = options
	let status: "done" | "error" | "cancelled" = "done"
	let firstNodeError: string | null = null
	let writeFailed = false
	const activityRunId = durablePlaybookRunId
	const app = getAppHandle()
	const playbookRun: PlaybookRun | null = app.getPlaybookRun(durablePlaybookRunId)
	const owner = playbookRun?.triggeringUserId
		? getToolJobStore(playbookRun.triggeringUserId).getMetadata(durablePlaybookRunId)?.owner
		: undefined
	const savedScope = app
		.listPlaybookRunEvents(durablePlaybookRunId, 1)
		.find((e) => e.eventType === "permission_scope")?.payload as
		| { profile?: import("$lib/types/settings").ToolPermissionProfileId; sessionId?: string }
		| undefined
	const toolPermissionScope =
		options.toolPermissionScope ??
		(savedScope && isInnerProfile(savedScope.profile)
			? { profile: savedScope.profile, sessionId: savedScope.sessionId, settings }
			: undefined) ??
		(owner && isInnerProfile(owner.profile)
			? { profile: owner.profile, sessionId: owner.sessionId, settings }
			: undefined)
	const reasoningEffort =
		requestedReasoningEffort === undefined
			? (playbookRun?.reasoningEffort ?? resolveReasoningEffort(settings, undefined) ?? null)
			: requestedReasoningEffort
	const playbookRunId = playbookRun?.id ?? null
	let stepMetadata = new Map<string, StepMetadata>()
	try {
		stepMetadata = collectStepMetadata(playbook)
	} catch (err) {
		console.warn(`Could not collect step metadata for run ${durablePlaybookRunId}:`, err)
	}
	const safeWrite = (line: string) => {
		if (writeFailed) return
		try {
			write(line)
		} catch {
			writeFailed = true
		}
	}
	const updatePlaybookRun = (patch: Parameters<ReturnType<typeof getAppHandle>["updatePlaybookRun"]>[1]) => {
		if (playbookRunId) app.updatePlaybookRun(playbookRunId, patch)
	}
	const appendPlaybookRunEvent = (eventType: string, payload: unknown, stepId: string | null = null) => {
		if (playbookRunId) app.appendPlaybookRunEvent(playbookRunId, eventType, payload, stepId)
	}
	const upsertPlaybookRunStep = (
		stepId: string,
		baseStepId: string,
		status: PlaybookRunStepStatus,
		patch: {
			requiresLlm?: boolean
			waitedForIdle?: boolean
			error?: string | null
			startedAt?: number | null
			completedAt?: number | null
		} = {},
	) => {
		if (!playbookRunId) return
		const metadata = stepMetadata.get(baseStepId)
		const input: PlaybookRunStepInput = {
			runId: playbookRunId,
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
		app.upsertPlaybookRunStep(input)
	}
	const finishPlaybookRun = (finalStatus: PlaybookRunStatus, error: string | null = null) => {
		updatePlaybookRun({
			status: finalStatus,
			currentStepId: null,
			completedAt: Date.now(),
			error,
		})
	}
	emitPlaybookActivity(activityRunId, playbook, "playbook.started", { reasoningEffort })
	if (!playbookRunId) {
		status = "error"
		const message = `Cannot start playbook run ${durablePlaybookRunId}: durable playbook run record does not exist`
		const ev = { type: "error" as const, error: message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToLiveRunStream(id, ev)
		emitPlaybookExecutionActivity(activityRunId, playbook, ev)
		finishLiveRunStream(id, "error")
		emitPlaybookActivity(activityRunId, playbook, "playbook.failed", { error: message })
		try {
			onFinished?.()
		} catch (err) {
			console.error("Run completion callback failed:", err)
		}
		return status
	}
	await persistPlaybookChange(() =>
		updatePlaybookRun({
			reasoningEffort,
			status: "running",
			startedAt: playbookRun?.startedAt ?? Date.now(),
			completedAt: null,
		}),
	)
	try {
		if (toolPermissionScope && isInnerProfile(toolPermissionScope.profile) && !savedScope)
			await persistPlaybookChange(() =>
				app.appendPlaybookRunEvent(durablePlaybookRunId, "permission_scope", {
					profile: toolPermissionScope.profile,
					sessionId: toolPermissionScope.sessionId,
				}),
			)
		assertInterruptedStepsCanResume(app, playbookRunId, stepMetadata)
		const resume = collectResumeOutputs(app, playbookRunId)
		await persistPlaybookChange(() =>
			appendPlaybookRunEvent("run_start", {
				playbookId: playbook.id,
				reasoningEffort,
				resumed: Boolean(resume),
				resumeStepCount: resume?.completedOutputs.size ?? 0,
			}),
		)
		for await (const event of executePlaybook(
			playbook,
			settings,
			entry.abort.signal,
			serializePlaybookInputs(initialOutputs),
			reasoningEffort,
			resume,
			{
				toolPermissionScope,
				agentWorkOwned,
				ignoreAgentIdle,
				runId: durablePlaybookRunId,
				playbookStack: options.playbookStack,
			},
		)) {
			if (event.type !== "node:token")
				await persistPlaybookChange(() =>
					app.withPlaybookTransaction(() => {
						const stepKey = "id" in event ? eventStepKey(event) : null
						appendPlaybookRunEvent(event.type, event, stepKey)
						if (event.type === "node:start") {
							updatePlaybookRun({ reasoningEffort, status: "running", currentStepId: stepKey })
							if (stepKey)
								upsertPlaybookRunStep(stepKey, event.id, "running", {
									startedAt: Date.now(),
									completedAt: null,
									error: null,
								})
						}
						if (event.type === "node:waiting") {
							updatePlaybookRun({ status: "waiting", currentStepId: stepKey })
							if (stepKey)
								upsertPlaybookRunStep(stepKey, event.id, "waiting", {
									requiresLlm: true,
									waitedForIdle: true,
								})
						}
						if (event.type === "node:complete") {
							updatePlaybookRun({ reasoningEffort, status: "running", currentStepId: null })
							if (stepKey)
								upsertPlaybookRunStep(stepKey, event.id, "succeeded", {
									completedAt: Date.now(),
									error: null,
								})
						}
						if (event.type === "node:skip") {
							if (stepKey)
								upsertPlaybookRunStep(stepKey, event.id, "skipped", {
									completedAt: Date.now(),
									error: null,
								})
						}
						if (event.type === "node:error") {
							firstNodeError ??= `Step "${event.label}" failed: ${event.error}`
							if (stepKey)
								upsertPlaybookRunStep(
									stepKey,
									event.id,
									entry.abort.signal.reason instanceof RuntimeShutdownError
										? "interrupted"
										: "failed",
									{ completedAt: Date.now(), error: event.error },
								)
						}
					}),
				)
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToLiveRunStream(id, event)
			emitPlaybookExecutionActivity(activityRunId, playbook, event)
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishLiveRunStream(id, status)
		await persistPlaybookChange(() =>
			app.withPlaybookTransaction(() => {
				if (!(entry.abort.signal.reason instanceof RuntimeShutdownError))
					finishPlaybookRun(
						status === "done" ? "succeeded" : status === "cancelled" ? "cancelled" : "failed",
						firstNodeError,
					)
				appendPlaybookRunEvent("run_end", { status, error: firstNodeError })
			}),
		)
		emitPlaybookActivity(activityRunId, playbook, "playbook.finished", { status })
	} catch (err: unknown) {
		status = "error"
		const message = errorMessage(err)
		const ev = { type: "error" as const, error: message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToLiveRunStream(id, ev)
		emitPlaybookExecutionActivity(activityRunId, playbook, ev)
		finishLiveRunStream(id, "error")
		await persistPlaybookChange(() =>
			app.withPlaybookTransaction(() => {
				if (!(entry.abort.signal.reason instanceof RuntimeShutdownError)) finishPlaybookRun("failed", message)
				appendPlaybookRunEvent("run_error", ev)
			}),
		)
		emitPlaybookActivity(activityRunId, playbook, "playbook.failed", { error: message })
	} finally {
		try {
			onFinished?.()
		} catch (err) {
			console.error("Run completion callback failed:", err)
		}
	}
	return status
}
