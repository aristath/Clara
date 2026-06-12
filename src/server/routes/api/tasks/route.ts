import { error, json, type RequestEvent } from "$lib/server/http-kit"
import {
	createDefaultTaskDefinition,
	getTaskMarkdown,
	listTaskEntries,
	saveTask,
	serializeTask,
} from "$lib/server/tasks/definitions"
import { readJsonObjectBody } from "$lib/server/http"

export function GET() {
	return json(listTaskEntries().map(serializeTask))
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const rawName = typeof body.name === "string" ? body.name.trim() : ""
	const name = rawName || "Untitled task"
	try {
		const task = createDefaultTaskDefinition(
			name,
			listTaskEntries().map((item) => item.id),
		)
		const saved = saveTask(task)
		return json({ ...serializeTask(saved), markdown: getTaskMarkdown(saved.id) ?? "" }, { status: 201 })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
