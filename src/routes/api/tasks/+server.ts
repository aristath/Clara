import { error, json, type RequestEvent } from "@sveltejs/kit"
import {
	createDefaultTaskDefinition,
	getTaskMarkdown,
	listTasks,
	saveTask,
} from "$lib/server/tasks/definitions"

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

export function GET() {
	return json(listTasks())
}

export async function POST({ request }: RequestEvent) {
	const body = await readBody(request)
	const rawName = typeof body.name === "string" ? body.name.trim() : ""
	const name = rawName || "Untitled task"
	try {
		const task = createDefaultTaskDefinition(name, listTasks().map((item) => item.id))
		const saved = saveTask(task)
		return json({ ...saved, markdown: getTaskMarkdown(saved.id) ?? "" }, { status: 201 })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
