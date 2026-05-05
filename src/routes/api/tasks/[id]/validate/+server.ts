import { error, json, type RequestEvent } from "@sveltejs/kit"
import { getTask } from "$lib/server/task-pipelines"

export function GET({ params }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Task id is required")
	const task = getTask(id)
	if (!task) error(404, "Task not found")
	return json({ ok: true, errors: [], warnings: [] })
}
