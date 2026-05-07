import { error, type RequestEvent } from "@sveltejs/kit"
import { getPipeline, lintPipeline, listTasks } from "$lib/server/task-pipelines"
import { loadSettings } from "$lib/server/settings"
import { ensureSchedulerStarted, wakeScheduler } from "$lib/server/scheduler"
import { startRun, emitToRun, finishRun, getRun, abortRun } from "$lib/server/run-registry"
import { startRunLog } from "$lib/server/run-log"
import { createRunRecord } from "$lib/server/run-history"
import { normalizeRunMode } from "$lib/run-mode"
import { pumpRun } from "$lib/server/run-pump"
import { getAppHandle } from "$lib/server/app-db"
import { DEFAULT_USER_ID } from "$lib/server/user-context"
import {
	acquirePipelineRun,
	PipelineAlreadyRunningError,
	pipelineAlreadyRunningMessage,
} from "$lib/server/pipeline-run-guard"

const SSE_HEADERS = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	"X-Accel-Buffering": "no",
}

function pipelineRunKey(id: string): string {
	return `pipeline:${id}`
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
	const [pipeline, settings] = await Promise.all([Promise.resolve(getPipeline(id)), loadSettings()])
	if (!pipeline) error(404, "Pipeline not found")
	if (!settings.defaultModel) error(400, "No model selected — configure one in settings")

	const lint = lintPipeline(id)
	if (!lint) error(404, "Pipeline not found")
	if (!lint.ok) error(400, lint.errors.join("; "))

	let body: { mode?: unknown; inputs?: unknown } = {}
	try { body = await request.json() } catch {}
	const runMode = normalizeRunMode(body.mode)
	const inputs = parseInputs(body.inputs)
	const runKey = pipelineRunKey(id)
	const existing = getRun(runKey)
	if (existing?.status === "running") error(409, "Already running")

	const tasks = listTasks()
	const encoder = new TextEncoder()
	const historyId = crypto.randomUUID()
	const runAsUserId = typeof locals?.userId === "string" && locals.userId ? locals.userId : DEFAULT_USER_ID
	let releasePipelineRun: (() => void) | null = null
	try {
		releasePipelineRun = acquirePipelineRun(id, { source: "manual", runId: historyId, title: pipeline.name })
	} catch (err) {
		if (err instanceof PipelineAlreadyRunningError) error(409, pipelineAlreadyRunningMessage(err.active))
		throw err
	}
	try {
		createRunRecord({ id: historyId, kind: "pipeline", title: pipeline.name, refId: id })
		getAppHandle().createTaskRun({
			id: historyId,
			taskId: id,
			mode: "manual",
			triggeringUserId: runAsUserId,
			runAsUserId,
			title: pipeline.name,
			inputs,
		})
	} catch (err) {
		releasePipelineRun()
		throw err
	}

	try {
		const stream = new ReadableStream({
			async start(controller) {
				const entry = startRun(runKey)
				const logger = startRunLog(runKey, pipeline.name, historyId)
				const write = (line: string) => controller.enqueue(encoder.encode(line))
				try {
					await pumpRun(runKey, pipeline, tasks, settings, entry, logger, write, {
						runMode,
						historyId,
						initialOutputs: inputs,
						durableTaskRunId: historyId,
						onFinished: wakeScheduler,
					})
				} finally {
					releasePipelineRun?.()
					try { controller.close() } catch { /* already closed */ }
				}
			},
		})

		return new Response(stream, { headers: { ...SSE_HEADERS, "X-Pipeline-Run-Id": historyId } })
	} catch (err) {
		releasePipelineRun()
		throw err
	}
}

export function DELETE({ params }: RequestEvent) {
	const runKey = pipelineRunKey(params.id!)
	const entry = getRun(runKey)
	if (!entry || entry.status !== "running") return new Response(null, { status: 404 })
	abortRun(runKey)
	emitToRun(runKey, { type: "done" })
	finishRun(runKey, "cancelled")
	return new Response(null, { status: 204 })
}

export function GET({ params }: RequestEvent) {
	const runKey = pipelineRunKey(params.id!)
	const entry = getRun(runKey)
	if (!entry) return new Response(null, { status: 204 })

	const encoder = new TextEncoder()
	let listener: ((line: string) => void) | null = null

	const stream = new ReadableStream({
		start(controller) {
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
