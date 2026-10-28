import type { PlaybookInputs } from "@clara/shared"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { ensurePlaybookQueueStarted, wakePlaybookQueue } from "$lib/server/playbooks/queue-worker"
import { enqueuePlaybookRun } from "$lib/server/playbooks/queue"
import type { WorkItem } from "$lib/server/core/app-store"
import { readJsonBody } from "$lib/server/http"
import { isRecord } from "$lib/server/records"
import { normalizePlaybookInputs } from "$lib/server/playbooks/input-values"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonBody(request)
	const requests = normalizeEnqueueRequests(body)
	await ensurePlaybookQueueStarted()
	const items: WorkItem[] = []
	for (const input of requests) {
		items.push(await enqueuePlaybookRun(input))
	}
	wakePlaybookQueue()
	if (items.length === 1) return json({ ok: true, item: serializeWorkItem(items[0]) }, { status: 201 })
	return json({ ok: true, items: items.map(serializeWorkItem) }, { status: 201 })
}

interface ApiEnqueueInput {
	playbook: string
	inputs?: PlaybookInputs
	title?: string
	dedupeKey?: string
	priority?: number
	reasoningEffort?: string
}

function normalizeEnqueueRequests(body: unknown): ApiEnqueueInput[] {
	const rawItems = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.items) ? body.items : [body]
	if (rawItems.length === 0) error(400, "At least one playbook enqueue request is required")
	if (rawItems.length > 500) error(400, "At most 500 playbook enqueue requests are allowed")
	return rawItems.map(normalizeEnqueueRequest)
}

function normalizeEnqueueRequest(raw: unknown): ApiEnqueueInput {
	if (!isRecord(raw)) error(400, "Playbook enqueue request must be an object")
	if (raw.eligibleAt !== undefined || raw.eligible_at !== undefined)
		error(400, "Delayed playbook scheduling is no longer supported")
	const playbook = typeof raw.playbook === "string" ? raw.playbook.trim() : ""
	if (!playbook) error(400, "playbook is required")
	return {
		playbook,
		inputs: normalizeInputs(raw.inputs),
		title: optionalString(raw.title),
		dedupeKey: optionalString(raw.dedupeKey ?? raw.dedupe_key),
		priority: optionalInteger(raw.priority, "priority"),
		...(raw.reasoning_effort !== undefined ? { reasoningEffort: optionalString(raw.reasoning_effort) } : {}),
	}
}

function normalizeInputs(raw: unknown): PlaybookInputs | undefined {
	try {
		return normalizePlaybookInputs(raw)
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
		playbookId: item.playbookId,
		runAsUserId: item.runAsUserId,
		title: item.title,
		inputs: item.inputs,
		dedupeKey: item.dedupeKey,
		priority: item.priority,
		reasoningEffort: item.reasoningEffort,
		status: item.status,
	}
}
