import { error, type RequestEvent } from "@sveltejs/kit"
import { getWorkflow } from "$lib/server/workflows"
import { loadSettings, type Settings } from "$lib/server/settings"
import { executeWorkflow } from "$lib/server/executor"
import { ensureWorkflowSchedulerStarted, wakeWorkflowScheduler } from "$lib/server/scheduler"
import { startRun, emitToRun, finishRun, getRun, abortRun } from "$lib/server/run-registry"
import { startRunLog } from "$lib/server/run-log"
import { appendRunEvent, createRunRecord, finishRunRecord } from "$lib/server/run-history"
import { fireHook } from "$lib/server/post-run-hook"
import { normalizeRunMode, type RunMode } from "$lib/run-mode"
import { emitWorkflowActivity, emitWorkflowExecutionActivity } from "$lib/server/workflow-activity"
import { beginRuntimeWork } from "$lib/server/runtime-busy"
import type { RunLogger } from "$lib/server/run-log"
import type { Workflow } from "$lib/types/workflow"

const SSE_HEADERS = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	"X-Accel-Buffering": "no",
}

/**
 * Pump executeWorkflow events through `write`, recording each into the
 * run-registry. Resilient: if `write` throws (client disconnect) we keep
 * iterating so the registry, log, and post-run hook still finalize.
 *
 * Returns the run's terminal status.
 */
export async function _pumpRun(
	id: string,
	workflow: Workflow,
	settings: Settings,
	entry: { abort: AbortController },
	logger: RunLogger,
	write: (line: string) => void,
	runMode: RunMode = "balanced",
	historyId?: string,
): Promise<"done" | "error" | "cancelled"> {
	let status: "done" | "error" | "cancelled" = "done"
	let firstNodeError: string | null = null
	let writeFailed = false
	const activityRunId = historyId ?? id
	const finishRuntimeWork = beginRuntimeWork("workflow", activityRunId)
	const safeWrite = (line: string) => {
		if (writeFailed) return
		try { write(line) } catch { writeFailed = true }
	}
	emitWorkflowActivity(activityRunId, workflow, "workflow.started", { mode: runMode })
	try {
		for await (const event of executeWorkflow(workflow, settings, entry.abort.signal, logger, undefined, runMode)) {
			safeWrite(`data: ${JSON.stringify(event)}\n\n`)
			emitToRun(id, event)
			emitWorkflowExecutionActivity(activityRunId, workflow, event)
			if (historyId) appendRunEvent(historyId, event.type, event)
			if (event.type === "node:error" && !firstNodeError) firstNodeError = event.error
		}
		status = entry.abort.signal.aborted ? "cancelled" : firstNodeError ? "error" : "done"
		finishRun(id, status)
		if (historyId) finishRunRecord(historyId, status, workflow.name, firstNodeError)
		emitWorkflowActivity(activityRunId, workflow, "workflow.finished", { status })
	} catch (err: any) {
		status = "error"
		const ev = { type: "error" as const, error: err.message }
		safeWrite(`data: ${JSON.stringify(ev)}\n\n`)
		emitToRun(id, ev)
		emitWorkflowExecutionActivity(activityRunId, workflow, ev)
		if (historyId) appendRunEvent(historyId, "error", ev)
		finishRun(id, "error")
		if (historyId) finishRunRecord(historyId, "error", workflow.name, err.message)
		emitWorkflowActivity(activityRunId, workflow, "workflow.failed", { error: err.message })
	} finally {
		logger.finish(status)
		finishRuntimeWork()
		wakeWorkflowScheduler()
	}
	return status
}

// POST — start a new run; streams events to the initiating client and
// pushes them into the registry so reconnecting clients can replay.
export async function POST({ params, request }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const id = params.id!
	const [workflow, settings] = await Promise.all([getWorkflow(id), loadSettings()])
	if (!workflow) error(404, "Not found")
	if (!settings.defaultModel) error(400, "No model selected — configure one in settings")
	let body: { mode?: unknown } = {}
	try { body = await request.json() } catch {}
	const runMode = normalizeRunMode(body.mode)

	const existing = getRun(id)
	if (existing?.status === "running") error(409, "Already running")

	const encoder = new TextEncoder()
	const historyId = crypto.randomUUID()
	createRunRecord({ id: historyId, kind: "workflow", title: workflow.name, refId: id })

	const stream = new ReadableStream({
		async start(controller) {
			const entry = startRun(id)
			const logger = startRunLog(id, workflow!.name)
			const write = (line: string) => controller.enqueue(encoder.encode(line))
			await _pumpRun(id, workflow!, settings, entry, logger, write, runMode, historyId)
			try { controller.close() } catch { /* already closed */ }
			const hookId = settings.postRunHook?.workflowId
			if (hookId && hookId !== id) {
				setImmediate(() => fireHook(hookId, logger.runId, settings))
			}
		},
	})

	return new Response(stream, { headers: { ...SSE_HEADERS, "X-Workflow-Run-Id": historyId } })
}

// DELETE — abort an active run.
export async function DELETE({ params }: RequestEvent) {
	const id = params.id!
	const entry = getRun(id)
	if (!entry || entry.status !== "running") return new Response(null, { status: 404 })
	abortRun(id)
	emitToRun(id, { type: "done" })
	finishRun(id, "cancelled")
	return new Response(null, { status: 204 })
}

// GET — reconnect to an active or recently completed run and replay all
// events seen so far, then stream any remaining events live.
export async function GET({ params }: RequestEvent) {
	const id = params.id!
	const entry = getRun(id)
	if (!entry) return new Response(null, { status: 204 })

	const encoder = new TextEncoder()
	let listener: ((line: string) => void) | null = null

	const stream = new ReadableStream({
		start(controller) {
			// Replay all events accumulated so far, and check if run already ended.
			let isDone = entry.status !== "running"
			if (entry.dropped > 0) {
				const ev = { type: "registry:truncated", dropped: entry.dropped }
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

			// Run still active — subscribe for future events.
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
