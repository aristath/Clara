import { resolveReasoningEffort } from "../llm/model-routing"
import type { PlaybookInputs } from "@clara/shared"
import { getAppHandle } from "../core/app-store"
import { loadSettings } from "../core/settings"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { getActivePlaybookRun, abortActivePlaybookRun, playbookAlreadyRunningMessage } from "./run-guard"
import { enqueueManualPlaybookRun } from "./queue"
import { ensurePlaybookQueueStarted, wakePlaybookQueue } from "./queue-worker"
import { getPlaybook, lintPlaybook } from "./definitions"
import { playbookContentHash } from "./hash"
import { normalizePlaybookInputs } from "./input-values"
import { persistPlaybookChange } from "./runtime-files/files"
import {
	abortLiveRunStream,
	emitToLiveRunStream,
	finishLiveRunStream,
	getLiveRunStream,
	startLiveRunStream,
} from "./live-run-streams"

import { isRecord } from "../records.ts"

const SSE_HEADERS = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	"X-Accel-Buffering": "no",
}

const QUEUED_CANCEL_REASON = "Manual playbook run cancelled before start"

export class ManualPlaybookRunError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message)
		this.name = "ManualPlaybookRunError"
	}
}

export interface ManualPlaybookRunRequest {
	playbookId: string
	/** Capability calls queue behind current work instead of rejecting it. */
	queue?: boolean
	/** Stable identity from the accepted tool job, for restart-safe attachment. */
	runId?: string
	triggeringUserId?: string
	runAsUserId?: string
	body?: unknown
}

export interface ManualPlaybookRunStart {
	playbookRunId: string
}

export function activeStreamIdForPlaybook(playbookId: string): string | null {
	const activeWork = getAppHandle().getActiveWorkItemForPlaybook(playbookId)
	if (activeWork) return activeWork.id
	const activeRun = getActivePlaybookRun(playbookId)
	return activeRun?.runId ?? null
}

export async function startManualPlaybookRun(request: ManualPlaybookRunRequest): Promise<ManualPlaybookRunStart> {
	const playbookId = request.playbookId
	const triggeringUserId = request.triggeringUserId ?? request.runAsUserId ?? DEFAULT_USER_ID
	const [playbook, lint] = await Promise.all([
		Promise.resolve(getPlaybook(playbookId)),
		Promise.resolve(lintPlaybook(playbookId)),
	])
	if (!lint) throw new ManualPlaybookRunError(404, "Playbook not found")
	if (!lint.ok) throw new ManualPlaybookRunError(400, lint.errors.join("; "))
	if (!playbook) throw new ManualPlaybookRunError(404, "Playbook not found")
	const runAsUserId =
		request.runAsUserId ?? (playbook.runAs === "caller" ? triggeringUserId : GLOBAL_PLAYBOOK_USER_ID)
	const settings = await runWithUserContext(runAsUserId, () => loadSettings())
	if (!settings.defaultModel) throw new ManualPlaybookRunError(400, "No model selected — configure one in settings")

	const body = isRecord(request.body) ? request.body : {}
	const reasoningEffort = resolveReasoningEffort(settings, body.reasoning_effort) ?? null
	let inputs: PlaybookInputs | undefined
	try {
		inputs = normalizePlaybookInputs(body.inputs)
	} catch (err) {
		throw new ManualPlaybookRunError(400, err instanceof Error ? err.message : "inputs must be an object")
	}
	const app = getAppHandle()
	const existing = request.runId ? app.getPlaybookRun(request.runId) : null
	if (existing) {
		if (
			existing.playbookId !== playbookId ||
			existing.runAsUserId !== runAsUserId ||
			existing.triggeringUserId !== triggeringUserId ||
			JSON.stringify(existing.inputs) !== JSON.stringify(inputs ?? {}) ||
			(body.reasoning_effort !== undefined && existing.reasoningEffort !== reasoningEffort)
		)
			throw new ManualPlaybookRunError(409, "Accepted playbook run identity conflicts with this request")
		await ensurePlaybookQueueStarted()
		wakePlaybookQueue()
		return { playbookRunId: existing.id }
	}
	const activeRun = getActivePlaybookRun(playbookId)
	if (activeRun && !request.queue) throw new ManualPlaybookRunError(409, playbookAlreadyRunningMessage(activeRun))
	const activeWork = app.getActiveWorkItemForPlaybook(playbookId)
	if (activeWork && !request.queue) {
		throw new ManualPlaybookRunError(
			409,
			`Playbook "${playbookId}" already has active work item "${activeWork.id}" (${activeWork.status})`,
		)
	}

	await ensurePlaybookQueueStarted()
	const playbookRunId = request.runId ?? crypto.randomUUID()
	try {
		startLiveRunStream(playbookRunId)
		emitToLiveRunStream(playbookRunId, {
			type: "node:waiting",
			id: "queued",
			label: playbook.name,
			reason: "work_queue",
		})
		const now = Date.now()
		const playbookHash = playbookContentHash(playbook)
		await persistPlaybookChange(() =>
			app.withPlaybookTransaction(() => {
				app.createPlaybookRun(
					{
						id: playbookRunId,
						playbookId,
						playbookHash,
						reasoningEffort,
						mode: "manual",
						triggeringUserId,
						runAsUserId,
						title: playbook.name,
						status: "queued",
						inputs,
						workItemId: playbookRunId,
					},
					now,
				)
				enqueueManualPlaybookRun(
					{
						id: playbookRunId,
						playbookId,
						playbookName: playbook.name,
						runAsUserId,
						inputs,
						reasoningEffort,
					},
					now,
					app,
				)
			}),
		)
		wakePlaybookQueue()
		return { playbookRunId }
	} catch (err) {
		finishLiveRunStream(playbookRunId, "error")
		throw err
	}
}

export function cancelManualPlaybookRun(playbookId: string, expectedRunId?: string): boolean {
	const app = getAppHandle()
	if (expectedRunId && app.getPlaybookRun(expectedRunId)?.playbookId !== playbookId) return false
	const streamId = expectedRunId ?? activeStreamIdForPlaybook(playbookId)
	const entry = streamId ? getLiveRunStream(streamId) : undefined
	const abortedActive =
		(!expectedRunId || getActivePlaybookRun(playbookId)?.runId === expectedRunId) &&
		abortActivePlaybookRun(playbookId)
	const abortedLive = Boolean(entry?.status === "running")
	const activeWork = expectedRunId
		? app.listWorkItems().find((item) => item.id === expectedRunId)
		: app.getActiveWorkItemForPlaybook(playbookId)
	const cancelledQueued = app.withPlaybookTransaction(() => {
		if (activeWork?.status !== "queued") return false
		const cancelled = Boolean(app.finishWorkItem(activeWork.id, "cancelled", QUEUED_CANCEL_REASON))
		if (cancelled)
			app.updatePlaybookRun(activeWork.id, {
				status: "cancelled",
				completedAt: Date.now(),
				error: QUEUED_CANCEL_REASON,
			})
		return cancelled
	})
	if (!abortedActive && !abortedLive && !cancelledQueued) return false
	if (abortedLive) {
		abortLiveRunStream(streamId!)
		emitToLiveRunStream(streamId!, { type: "cancelled" })
		finishLiveRunStream(streamId!, "cancelled")
	}
	return true
}

export function streamManualPlaybookRun(playbookId: string, headers: Record<string, string> = {}): Response {
	const streamId = activeStreamIdForPlaybook(playbookId)
	return streamId ? streamLivePlaybookRun(streamId, headers) : new Response(null, { status: 204 })
}

export function streamManualPlaybookRunById(playbookRunId: string, headers: Record<string, string> = {}): Response {
	return streamLivePlaybookRun(playbookRunId, headers)
}

function streamLivePlaybookRun(streamId: string, headers: Record<string, string> = {}): Response {
	const entry = streamId ? getLiveRunStream(streamId) : undefined
	if (!entry) return new Response(null, { status: 204 })

	const encoder = new TextEncoder()
	let listener: ((line: string) => void) | null = null

	const stream = new ReadableStream({
		start(controller) {
			let isDone = entry.status !== "running"
			if (entry.dropped > 0) {
				const ev = { type: "live-stream:truncated", dropped: entry.dropped }
				try {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
				} catch {
					/* stream consumer already disconnected */
				}
			}
			for (const line of entry.events) {
				try {
					controller.enqueue(encoder.encode(line))
				} catch {
					/* stream consumer already disconnected */
				}
				try {
					const ev = JSON.parse(line.slice(6)) as { type?: string }
					if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") isDone = true
				} catch {
					/* non-JSON keepalive or partial replay line — ignore */
				}
			}
			for (const [stepId, text] of entry.tokenBuffers) {
				if (!text) continue
				const ev = { type: "node:token", id: stepId, text }
				try {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
				} catch {
					/* stream consumer already disconnected */
				}
			}

			if (isDone) {
				controller.close()
				return
			}

			listener = (line: string) => {
				try {
					controller.enqueue(encoder.encode(line))
					const ev = JSON.parse(line.slice(6)) as { type?: string }
					if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
						if (listener) entry.listeners.delete(listener)
						try {
							controller.close()
						} catch {
							/* controller already closed */
						}
					}
				} catch {
					/* stream consumer disconnected or non-JSON line — drop it */
				}
			}
			entry.listeners.add(listener)
		},
		cancel() {
			if (listener) entry.listeners.delete(listener)
		},
	})

	return new Response(stream, { headers: { ...SSE_HEADERS, ...headers } })
}
