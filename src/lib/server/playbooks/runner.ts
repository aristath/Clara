import { resolveReasoningEffort } from "../llm/model-routing"
import { interpretationCall } from "./interpretation-engine"
import { resolvePlaybookCwd } from "../core/workspace"
import { isInnerProfile } from "@clara/shared"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import type { ToolPermissionScope } from "../tools/permissions"
import { persistPlaybookChange } from "./runtime-files/files"
import { RuntimeShutdownError } from "../core/shutdown"
import type { PlaybookInputs } from "@clara/shared"
import { serializePlaybookInputs } from "./input-values.ts"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { executePlaybook, playbookToExecutionTarget } from "./executor"
import type { PlaybookExecutionResumeState } from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import { emitToLiveRunStream, finishLiveRunStream } from "./live-run-streams"
import { emitPlaybookActivity, emitPlaybookExecutionActivity } from "./activity"
import { getAppHandle, type PlaybookRun, type PlaybookRunStatus } from "../core/app-store"
import { errorMessage } from "@clara/shared"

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
		{ profile?: import("$lib/types/settings").ToolPermissionProfileId; sessionId?: string } | undefined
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
	let stepMetadata: Record<string, StepMetadata> = {}
	let checkpointDirectory: string | undefined
	try {
		const target = playbookToExecutionTarget(playbook)
		stepMetadata = interpretationCall("execution-metadata", [target.steps])
		checkpointDirectory = resolvePlaybookCwd(playbook.id, target.cwd)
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
		const saved = await persistPlaybookChange(() =>
			app.prepareExecutionResume(playbookRunId, stepMetadata, checkpointDirectory),
		)
		const resume: PlaybookExecutionResumeState | undefined = saved
			? { completedOutputs: new Map(Object.entries(saved.outputs)), interruptedSteps: new Set(saved.interrupted) }
			: undefined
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
			if (event.type !== "node:token") {
				const failure = await persistPlaybookChange(() =>
					app.recordExecutionEvent(
						playbookRunId,
						event,
						stepMetadata,
						reasoningEffort,
						entry.abort.signal.reason instanceof RuntimeShutdownError,
					),
				)
				firstNodeError ??= failure
			}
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
