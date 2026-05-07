import { error, json, type RequestEvent } from "@sveltejs/kit"
import { deleteTask, getTask, getTaskMarkdown, saveTaskMarkdown } from "$lib/server/tasks/definitions"
import { ensureSchedulerStarted, syncScheduler } from "$lib/server/scheduling/scheduler"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
	let body: unknown
	try {
		body = await request.json()
	} catch {
		error(400, "Invalid JSON")
	}
	if (!isRecord(body)) error(400, "JSON body must be an object")
	return body
}

export function GET({ params }: RequestEvent) {
	const id = params.id!
	const task = getTask(id)
	if (!task) error(404, "Task not found")
	return json({ ...task, markdown: getTaskMarkdown(id) ?? "" })
}

export async function PUT({ params, request }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	const existing = getTask(id)
	if (!existing) error(404, "Task not found")
	const body = await readBody(request)
	const markdown = typeof body.markdown === "string" ? body.markdown : ""
	if (!markdown.trim()) error(400, "markdown must be a non-empty string")
	try {
		const saved = saveTaskMarkdown(id, markdown)
		await syncScheduler()
		return json({ ...saved, markdown: getTaskMarkdown(id) ?? "" })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export async function DELETE({ params }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	if (!getTask(id)) error(404, "Task not found")
	try {
		deleteTask(id)
		await syncScheduler()
	} catch (err: unknown) {
		error(409, err instanceof Error ? err.message : String(err))
	}
	return json({ ok: true })
}
