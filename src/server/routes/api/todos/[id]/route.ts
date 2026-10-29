import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { getTodoHandle, type TodoItemPatch, type TodoPriority } from "$lib/server/todos/store"
import { readJsonObjectBody } from "$lib/server/http"
import { errorMessage } from "@clara/shared"

function todoId(params: Record<string, string>): number {
	const id = Number(params.id)
	if (!Number.isInteger(id) || id <= 0) error(400, "invalid todo id")
	return id
}

export async function PATCH({ params, request }: RequestEvent) {
	const id = todoId(params)
	const body = await readJsonObjectBody(request)
	const patch: TodoItemPatch = {}
	if (typeof body.title === "string") patch.title = body.title
	if (typeof body.description === "string") patch.description = body.description
	if (typeof body.done === "boolean") patch.done = body.done
	if (typeof body.priority === "string") patch.priority = body.priority as TodoPriority
	if (Array.isArray(body.tags)) patch.tags = body.tags as string[]
	if (Array.isArray(body.dependencyIds)) patch.dependencyIds = body.dependencyIds as number[]
	if (isObject(body.dueAt) || typeof body.dueAt === "string" || body.dueAt === null) patch.dueAt = body.dueAt
	if (isObject(body.metadata)) patch.metadata = body.metadata
	if (typeof body.sortOrder === "number" || body.sortOrder === null) patch.sortOrder = body.sortOrder
	if (typeof body.archived === "boolean") patch.archived = body.archived
	if (isObject(body.recurrence) || body.recurrence === null) patch.recurrence = body.recurrence
	let item
	try {
		item = await getTodoHandle().updateItem(id, patch)
	} catch (err) {
		error(400, errorMessage(err, "Invalid todo"))
	}
	if (!item) error(404, "todo not found")
	return json(item)
}

export function DELETE({ params }: RequestEvent) {
	const id = todoId(params)
	if (!getTodoHandle().deleteItem(id)) error(404, "todo not found")
	return json({ ok: true })
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
