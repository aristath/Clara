import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readSchedulerSnapshot } from "$lib/server/scheduling/observability"
import { ensureSchedulerStarted, wakeScheduler } from "$lib/server/scheduling/scheduler"
import { enqueueTaskRun } from "$lib/server/scheduling/queue"
import type { WorkItem } from "$lib/server/core/app-db"
import { normalizeEpochTimestampMs } from "$lib/server/core/time"
import { isRecord, readJsonBody } from "$lib/server/http"
import { normalizeTaskInputs } from "$lib/server/tasks/input-values"

export function GET() {
	return json(readSchedulerSnapshot())
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonBody(request)
	const requests = normalizeEnqueueRequests(body)
	await ensureSchedulerStarted()
	const items: WorkItem[] = []
	for (const input of requests) {
		items.push(await enqueueTaskRun(input))
	}
	wakeScheduler()
	if (items.length === 1) return json({ ok: true, item: serializeWorkItem(items[0]) }, { status: 201 })
	return json({ ok: true, items: items.map(serializeWorkItem) }, { status: 201 })
}

interface ApiEnqueueInput {
	task: string
	inputs?: Record<string, string>
	title?: string
	dedupeKey?: string
	priority?: number
	eligibleAt?: number
}

function normalizeEnqueueRequests(body: unknown): ApiEnqueueInput[] {
	const rawItems = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.items) ? body.items : [body]
	if (rawItems.length === 0) error(400, "At least one task enqueue request is required")
	if (rawItems.length > 500) error(400, "At most 500 task enqueue requests are allowed")
	return rawItems.map(normalizeEnqueueRequest)
}

function normalizeEnqueueRequest(raw: unknown): ApiEnqueueInput {
	if (!isRecord(raw)) error(400, "Task enqueue request must be an object")
	const task = typeof raw.task === "string" ? raw.task.trim() : ""
	if (!task) error(400, "task is required")
	return {
		task,
		inputs: normalizeInputs(raw.inputs),
		title: optionalString(raw.title),
		dedupeKey: optionalString(raw.dedupeKey ?? raw.dedupe_key),
		priority: optionalInteger(raw.priority, "priority"),
		eligibleAt: optionalEpochTimestampMs(raw.eligibleAt ?? raw.eligible_at, "eligibleAt"),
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

function optionalEpochTimestampMs(raw: unknown, field: string): number | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined
	const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN
	try {
		return normalizeEpochTimestampMs(value, field)
	} catch (err) {
		error(
			400,
			err instanceof Error ? err.message : `${field} must be an epoch timestamp in seconds or milliseconds`,
		)
	}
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
		eligibleAt: item.eligibleAt,
	}
}
