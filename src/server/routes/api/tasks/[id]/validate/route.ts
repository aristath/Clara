import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { lintTask } from "$lib/server/tasks/definitions"

export function GET({ params }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Task id is required")
	const result = lintTask(id)
	if (!result) error(404, "Task not found")
	return json(result)
}
