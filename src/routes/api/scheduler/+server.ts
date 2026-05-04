import { error, json, type RequestEvent } from "@sveltejs/kit"
import { readSchedulerSnapshot } from "$lib/server/scheduler-observability"
import { ensureWorkflowSchedulerStarted, wakeWorkflowScheduler } from "$lib/server/scheduler"
import { enqueueWorkflowRun } from "$lib/server/workflow-queue"
import type { WorkItem } from "$lib/server/app-db"

export function GET() {
	return json(readSchedulerSnapshot())
}

export async function POST({ request }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const body = await request.json()
	const requests = normalizeEnqueueRequests(body)
	const items: WorkItem[] = []
	for (const input of requests) {
		items.push(await enqueueWorkflowRun(input))
	}
	wakeWorkflowScheduler()
	if (items.length === 1) return json({ ok: true, item: serializeWorkItem(items[0]) }, { status: 201 })
	return json({ ok: true, items: items.map(serializeWorkItem) }, { status: 201 })
}

interface ApiEnqueueInput {
	workflow: string
	inputs?: Record<string, string>
	title?: string
	dedupeKey?: string
	priority?: number
	eligibleAt?: number
}

function normalizeEnqueueRequests(body: unknown): ApiEnqueueInput[] {
	const rawItems = Array.isArray(body)
		? body
		: isRecord(body) && Array.isArray(body.items)
			? body.items
			: [body]
	if (rawItems.length === 0) error(400, "At least one workflow enqueue request is required")
	if (rawItems.length > 500) error(400, "At most 500 workflow enqueue requests are allowed")
	return rawItems.map(normalizeEnqueueRequest)
}

function normalizeEnqueueRequest(raw: unknown): ApiEnqueueInput {
	if (!isRecord(raw)) error(400, "Workflow enqueue request must be an object")
	const workflow = typeof raw.workflow === "string" ? raw.workflow.trim() : ""
	if (!workflow) error(400, "workflow is required")
	return {
		workflow,
		inputs: normalizeInputs(raw.inputs),
		title: optionalString(raw.title),
		dedupeKey: optionalString(raw.dedupeKey ?? raw.dedupe_key),
		priority: optionalInteger(raw.priority, "priority"),
		eligibleAt: optionalInteger(raw.eligibleAt ?? raw.eligible_at, "eligibleAt"),
	}
}

function normalizeInputs(raw: unknown): Record<string, string> | undefined {
	if (raw === undefined || raw === null) return undefined
	if (!isRecord(raw)) error(400, "inputs must be an object")
	return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)]))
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
		taskId: item.taskId,
		workflowId: item.workflowId,
		runAsUserId: item.runAsUserId,
		title: item.title,
		inputs: item.inputs,
		dedupeKey: item.dedupeKey,
		priority: item.priority,
		status: item.status,
		eligibleAt: item.eligibleAt,
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
