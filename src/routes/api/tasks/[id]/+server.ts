import { error, json, type RequestEvent } from "@sveltejs/kit"
import { deleteTask, getTask, saveTask } from "$lib/server/task-pipelines"
import { validateTaskDefinition } from "$lib/server/task-pipeline-validation"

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
	return json(task)
}

export async function PUT({ params, request }: RequestEvent) {
	const id = params.id!
	const existing = getTask(id)
	if (!existing) error(404, "Task not found")
	const body = await readBody(request)
	try {
		const updated = validateTaskDefinition({ ...existing, ...body, id })
		return json(saveTask(updated))
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export function DELETE({ params }: RequestEvent) {
	const id = params.id!
	if (!getTask(id)) error(404, "Task not found")
	try {
		deleteTask(id)
	} catch (err: unknown) {
		error(409, err instanceof Error ? err.message : String(err))
	}
	return json({ ok: true })
}
