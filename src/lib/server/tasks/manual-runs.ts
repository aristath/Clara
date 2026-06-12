import { getAppHandle } from "../core/app-db"
import { loadSettings } from "../core/settings"
import { GLOBAL_TASK_USER_ID } from "../core/paths"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { getActiveTaskRun, abortActiveTaskRun, taskAlreadyRunningMessage } from "../scheduling/run-guard"
import { enqueueManualTaskRun } from "../scheduling/queue"
import { ensureSchedulerStarted, wakeScheduler } from "../scheduling/scheduler"
import { getTask, lintTask } from "./definitions"
import { taskContentHash } from "./hash"
import { normalizeTaskInputs } from "./input-values"
import {
	abortLiveRunStream,
	emitToLiveRunStream,
	finishLiveRunStream,
	getLiveRunStream,
	startLiveRunStream,
} from "./live-run-streams"
import { normalizeRunMode } from "@clara/shared"

const SSE_HEADERS = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	"X-Accel-Buffering": "no",
}

const QUEUED_CANCEL_REASON = "Manual task run cancelled before start"

export class ManualTaskRunError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message)
		this.name = "ManualTaskRunError"
	}
}

export interface ManualTaskRunRequest {
	taskId: string
	triggeringUserId?: string
	runAsUserId?: string
	body?: unknown
}

export interface ManualTaskRunStart {
	taskRunId: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function activeStreamIdForTask(taskId: string): string | null {
	const activeWork = getAppHandle().getActiveWorkItemForTask(taskId)
	if (activeWork) return activeWork.id
	const activeRun = getActiveTaskRun(taskId)
	return activeRun?.runId ?? null
}

export async function startManualTaskRun(request: ManualTaskRunRequest): Promise<ManualTaskRunStart> {
	const taskId = request.taskId
	const triggeringUserId = request.triggeringUserId ?? request.runAsUserId ?? DEFAULT_USER_ID
	const runAsUserId = request.runAsUserId ?? GLOBAL_TASK_USER_ID
	const [task, lint, settings] = await Promise.all([
		Promise.resolve(getTask(taskId)),
		Promise.resolve(lintTask(taskId)),
		runWithUserContext(runAsUserId, () => loadSettings()),
	])
	if (!lint) throw new ManualTaskRunError(404, "Task not found")
	if (!lint.ok) throw new ManualTaskRunError(400, lint.errors.join("; "))
	if (!task) throw new ManualTaskRunError(404, "Task not found")
	if (!settings.defaultModel) throw new ManualTaskRunError(400, "No model selected — configure one in settings")

	const body = isRecord(request.body) ? request.body : {}
	const runMode = normalizeRunMode(body.mode)
	let inputs: Record<string, string> | undefined
	try {
		inputs = normalizeTaskInputs(body.inputs)
	} catch (err) {
		throw new ManualTaskRunError(400, err instanceof Error ? err.message : "inputs must be an object")
	}
	const app = getAppHandle()
	const activeRun = getActiveTaskRun(taskId)
	if (activeRun) throw new ManualTaskRunError(409, taskAlreadyRunningMessage(activeRun))
	const activeWork = app.getActiveWorkItemForTask(taskId)
	if (activeWork) {
		throw new ManualTaskRunError(
			409,
			`Task "${taskId}" already has active work item "${activeWork.id}" (${activeWork.status})`,
		)
	}

	await ensureSchedulerStarted()
	const taskRunId = crypto.randomUUID()
	try {
		const now = Date.now()
		app.db.transaction(() => {
			app.createTaskRun(
				{
					id: taskRunId,
					taskId,
					taskHash: taskContentHash(task),
					mode: "manual",
					triggeringUserId,
					runAsUserId,
					title: task.name,
					status: "queued",
					inputs,
					workItemId: taskRunId,
				},
				now,
			)
			enqueueManualTaskRun(
				{
					id: taskRunId,
					taskId,
					taskName: task.name,
					runAsUserId,
					inputs,
					runMode,
				},
				now,
				app,
			)
		})()
		startLiveRunStream(taskRunId)
		emitToLiveRunStream(taskRunId, { type: "node:waiting", id: "queued", label: task.name, reason: "work_queue" })
		wakeScheduler()
		return { taskRunId }
	} catch (err) {
		finishLiveRunStream(taskRunId, "error")
		throw err
	}
}

export function cancelManualTaskRun(taskId: string): boolean {
	const streamId = activeStreamIdForTask(taskId)
	const entry = streamId ? getLiveRunStream(streamId) : undefined
	const abortedActive = abortActiveTaskRun(taskId)
	const abortedLive = Boolean(entry?.status === "running")
	const app = getAppHandle()
	const activeWork = app.getActiveWorkItemForTask(taskId)
	const cancelledQueued =
		activeWork?.status === "queued"
			? Boolean(app.finishWorkItem(activeWork.id, "cancelled", QUEUED_CANCEL_REASON))
			: false
	if (cancelledQueued) {
		app.updateTaskRun(activeWork!.id, {
			status: "cancelled",
			completedAt: Date.now(),
			error: QUEUED_CANCEL_REASON,
		})
	}
	if (!abortedActive && !abortedLive && !cancelledQueued) return false
	if (abortedLive) {
		abortLiveRunStream(streamId!)
		emitToLiveRunStream(streamId!, { type: "cancelled" })
		finishLiveRunStream(streamId!, "cancelled")
	}
	return true
}

export function streamManualTaskRun(taskId: string, headers: Record<string, string> = {}): Response {
	const streamId = activeStreamIdForTask(taskId)
	return streamId ? streamLiveTaskRun(streamId, headers) : new Response(null, { status: 204 })
}

export function streamManualTaskRunById(taskRunId: string, headers: Record<string, string> = {}): Response {
	return streamLiveTaskRun(taskRunId, headers)
}

function streamLiveTaskRun(streamId: string, headers: Record<string, string> = {}): Response {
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
