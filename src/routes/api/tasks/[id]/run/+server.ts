import { error, type RequestEvent } from "@sveltejs/kit"
import { getTask, lintTask } from "$lib/server/tasks/definitions"
import { loadSettings } from "$lib/server/core/settings"
import { ensureSchedulerStarted, wakeScheduler } from "$lib/server/scheduling/scheduler"
import {
	abortLiveRunStream,
	emitToLiveRunStream,
	finishLiveRunStream,
	getLiveRunStream,
	startLiveRunStream,
} from "$lib/server/tasks/live-run-streams"
import { normalizeRunMode } from "$lib/run-mode"
import { taskContentHash } from "$lib/server/tasks/hash"
import { getAppHandle } from "$lib/server/core/app-db"
import { enqueueManualTaskRun } from "$lib/server/scheduling/queue"
import { DEFAULT_USER_ID, runWithUserContext } from "$lib/server/core/users"
import {
	abortActiveTaskRun,
	getActiveTaskRun,
	taskAlreadyRunningMessage,
} from "$lib/server/scheduling/run-guard"

const SSE_HEADERS = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	"X-Accel-Buffering": "no",
}

function taskRunKey(id: string): string {
	return `task:${id}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseInputs(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) return undefined
	return Object.fromEntries(Object.entries(value).map(([key, raw]) => [key, String(raw)]))
}

function streamRun(runKey: string, headers: Record<string, string> = {}) {
	const entry = getLiveRunStream(runKey)
	if (!entry) return new Response(null, { status: 204 })

	const encoder = new TextEncoder()
	let listener: ((line: string) => void) | null = null

	const stream = new ReadableStream({
		start(controller) {
			let isDone = entry.status !== "running"
			if (entry.dropped > 0) {
				const ev = { type: "live-stream:truncated", dropped: entry.dropped }
				try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`)) } catch {}
			}
			for (const line of entry.events) {
				try { controller.enqueue(encoder.encode(line)) } catch {}
				try {
					const ev = JSON.parse(line.slice(6))
					if (ev.type === "done" || ev.type === "error") isDone = true
				} catch {}
			}
			for (const [stepId, text] of entry.tokenBuffers) {
				if (!text) continue
				const ev = { type: "node:token", id: stepId, text }
				try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`)) } catch {}
			}

			if (isDone) { controller.close(); return }

			listener = (line: string) => {
				try {
					controller.enqueue(encoder.encode(line))
					const ev = JSON.parse(line.slice(6))
					if (ev.type === "done" || ev.type === "error") {
						if (listener) entry.listeners.delete(listener)
						try { controller.close() } catch {}
					}
				} catch {}
			}
			entry.listeners.add(listener)
		},
		cancel() {
			if (listener) entry.listeners.delete(listener)
		},
	})

	return new Response(stream, { headers: { ...SSE_HEADERS, ...headers } })
}

export async function POST({ params, request, locals }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	const runAsUserId = typeof locals?.userId === "string" && locals.userId ? locals.userId : DEFAULT_USER_ID
	const [task, settings] = await Promise.all([
		Promise.resolve(getTask(id)),
		runWithUserContext(runAsUserId, () => loadSettings()),
	])
	if (!task) error(404, "Task not found")
	if (!settings.defaultModel) error(400, "No model selected — configure one in settings")

	const lint = lintTask(id)
	if (!lint) error(404, "Task not found")
	if (!lint.ok) error(400, lint.errors.join("; "))

	let body: { mode?: unknown; inputs?: unknown } = {}
	try { body = await request.json() } catch {}
	const runMode = normalizeRunMode(body.mode)
	const inputs = parseInputs(body.inputs)
	const app = getAppHandle()
	const runKey = taskRunKey(id)
	const existing = getLiveRunStream(runKey)
	if (existing?.status === "running") error(409, "Already running")
	const activeRun = getActiveTaskRun(id)
	if (activeRun) error(409, taskAlreadyRunningMessage(activeRun))
	const activeWork = app.getActiveWorkItemForTask(id)
	if (activeWork) error(409, `Task "${id}" already has active work item "${activeWork.id}" (${activeWork.status})`)

	const taskRunId = crypto.randomUUID()
	try {
		const now = Date.now()
		app.db.transaction(() => {
			app.createTaskRun({
				id: taskRunId,
				taskId: id,
				taskHash: taskContentHash(task),
				mode: "manual",
				triggeringUserId: runAsUserId,
				runAsUserId,
				title: task.name,
				status: "queued",
				inputs,
				workItemId: taskRunId,
			}, now)
			enqueueManualTaskRun({
				id: taskRunId,
				taskId: id,
				taskName: task.name,
				runAsUserId,
				inputs,
				runMode,
			}, now, app)
		})()
		startLiveRunStream(runKey)
		emitToLiveRunStream(runKey, { type: "node:waiting", id: "queued", label: task.name, reason: "work_queue" })
		wakeScheduler()
		return streamRun(runKey, { "X-Task-Run-Id": taskRunId })
	} catch (err) {
		finishLiveRunStream(runKey, "error")
		throw err
	}
}

export function DELETE({ params }: RequestEvent) {
	const runKey = taskRunKey(params.id!)
	const entry = getLiveRunStream(runKey)
	const abortedActive = abortActiveTaskRun(params.id!)
	const abortedLive = Boolean(entry && entry.status === "running")
	const app = getAppHandle()
	const activeWork = app.getActiveWorkItemForTask(params.id!)
	const queuedCancelReason = "Manual task run cancelled before start"
	const cancelledQueued = activeWork?.status === "queued"
		? Boolean(app.finishWorkItem(activeWork.id, "cancelled", queuedCancelReason))
		: false
	if (cancelledQueued) {
		app.updateTaskRun(activeWork!.id, {
			status: "cancelled",
			completedAt: Date.now(),
			error: queuedCancelReason,
		})
	}
	if (!abortedActive && !abortedLive && !cancelledQueued) return new Response(null, { status: 404 })
	if (abortedLive) {
		abortLiveRunStream(runKey)
		emitToLiveRunStream(runKey, { type: "done" })
		finishLiveRunStream(runKey, "cancelled")
	}
	return new Response(null, { status: 204 })
}

export function GET({ params }: RequestEvent) {
	const runKey = taskRunKey(params.id!)
	return streamRun(runKey)
}
