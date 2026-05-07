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
import { startRunLog } from "$lib/server/tasks/logs"
import { normalizeRunMode } from "$lib/run-mode"
import { pumpRun } from "$lib/server/tasks/runner"
import { taskContentHash } from "$lib/server/tasks/hash"
import { getAppHandle } from "$lib/server/core/app-db"
import { DEFAULT_USER_ID, runWithUserContext } from "$lib/server/core/users"
import {
	abortActiveTaskRun,
	acquireTaskRun,
	TaskAlreadyRunningError,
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
	const runKey = taskRunKey(id)
	const existing = getLiveRunStream(runKey)
	if (existing?.status === "running") error(409, "Already running")

	const encoder = new TextEncoder()
	const taskRunId = crypto.randomUUID()
	const abort = new AbortController()
	let releaseTaskRun: (() => void) | null = null
	try {
		releaseTaskRun = acquireTaskRun(id, { source: "manual", runId: taskRunId, title: task.name, abort })
	} catch (err) {
		if (err instanceof TaskAlreadyRunningError) error(409, taskAlreadyRunningMessage(err.active))
		throw err
	}
	try {
		getAppHandle().createTaskRun({
			id: taskRunId,
			taskId: id,
			taskHash: taskContentHash(task),
			mode: "manual",
			triggeringUserId: runAsUserId,
			runAsUserId,
			title: task.name,
			inputs,
		})
	} catch (err) {
		releaseTaskRun()
		throw err
	}

	try {
		const stream = new ReadableStream({
			async start(controller) {
				const entry = startLiveRunStream(runKey, abort)
				const logger = startRunLog(runKey, task.name, taskRunId)
				const write = (line: string) => controller.enqueue(encoder.encode(line))
				try {
					await runWithUserContext(runAsUserId, async () => {
						await pumpRun(runKey, task, settings, entry, logger, write, {
							runMode,
							initialOutputs: inputs,
							durableTaskRunId: taskRunId,
							onFinished: wakeScheduler,
						})
					})
				} finally {
					releaseTaskRun?.()
					try { controller.close() } catch { /* already closed */ }
				}
			},
		})

		return new Response(stream, { headers: { ...SSE_HEADERS, "X-Task-Run-Id": taskRunId } })
	} catch (err) {
		releaseTaskRun()
		throw err
	}
}

export function DELETE({ params }: RequestEvent) {
	const runKey = taskRunKey(params.id!)
	const entry = getLiveRunStream(runKey)
	const abortedActive = abortActiveTaskRun(params.id!)
	const abortedLive = Boolean(entry && entry.status === "running")
	if (!abortedActive && !abortedLive) return new Response(null, { status: 404 })
	if (abortedLive) {
		abortLiveRunStream(runKey)
		emitToLiveRunStream(runKey, { type: "done" })
		finishLiveRunStream(runKey, "cancelled")
	}
	return new Response(null, { status: 204 })
}

export function GET({ params }: RequestEvent) {
	const runKey = taskRunKey(params.id!)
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

	return new Response(stream, { headers: SSE_HEADERS })
}
