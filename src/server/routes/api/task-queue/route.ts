import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { ensureTaskQueueStarted, wakeTaskQueue } from "$lib/server/tasks/queue-worker"
import { enqueueTaskRun } from "$lib/server/tasks/queue"
import type { WorkItem } from "$lib/server/core/app-db"
import { isRecord, readJsonBody } from "$lib/server/http"
import { normalizeTaskInputs } from "$lib/server/tasks/input-values"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonBody(request)
	const requests = normalizeEnqueueRequests(body)
	await ensureTaskQueueStarted()
	const items: WorkItem[] = []
	for (const input of requests) {
		items.push(await enqueueTaskRun(input))
	}
	wakeTaskQueue()
	if (items.length === 1) return json({ ok: true, item: serializeWorkItem(items[0]) }, { status: 201 })
	return json({ ok: true, items: items.map(serializeWorkItem) }, { status: 201 })
}

interface ApiEnqueueInput {
	task: string
	inputs?: Record<string, string>
	title?: string
	dedupeKey?: string
	priority?: number
}

function normalizeEnqueueRequests(body: unknown): ApiEnqueueInput[] {
	const rawItems = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.items) ? body.items : [body]
	if (rawItems.length === 0) error(400, "At least one task enqueue request is required")
	if (rawItems.length > 500) error(400, "At most 500 task enqueue requests are allowed")
	return rawItems.map(normalizeEnqueueRequest)
}

function normalizeEnqueueRequest(raw: unknown): ApiEnqueueInput {
	if (!isRecord(raw)) error(400, "Task enqueue request must be an object")
	if (raw.eligibleAt !== undefined || raw.eligible_at !== undefined)
		error(400, "Delayed task scheduling is no longer supported")
	const task = typeof raw.task === "string" ? raw.task.trim() : ""
	if (!task) error(400, "task is required")
	return {
		task,
		inputs: normalizeInputs(raw.inputs),
		title: optionalString(raw.title),
		dedupeKey: optionalString(raw.dedupeKey ?? raw.dedupe_key),
		priority: optionalInteger(raw.priority, "priority"),
	}
}

function normalizeInputs(raw: unknown): Record<string, string> | undefined {
	try {
		return normalizeTaskInputs(raw)
	} catch (err) {
		error(400, err instanceof Error ? err.message : "inputs must be an object")
	}
}

function optionalString(raw: unknown): string | undefined {
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined
}

function optionalInteger(raw: unknown, field: string): number | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined
	const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN
	if (!Number.isFinite(value)) error(400, `${field} must be a finite number`)
	return Math.floor(value)
}

function serializeWorkItem(item: WorkItem) {
	return {
		id: item.id,
		scheduleId: item.scheduleId,
		taskId: item.taskId,
		runAsUserId: item.runAsUserId,
		title: item.title,
		inputs: item.inputs,
		dedupeKey: item.dedupeKey,
		priority: item.priority,
		runMode: item.runMode,
		status: item.status,
	}
}
