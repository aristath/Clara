import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { getTodoHandle, type TodoPriority } from "$lib/server/todos/store"
import { readJsonObjectBody } from "$lib/server/http"
import { errorMessage } from "@clara/shared"

export function GET({ url }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	const doneParam = url.searchParams.get("done")
	const done = doneParam === null ? undefined : doneParam === "true"
	return json({ todos: getTodoHandle().queryItems({ query, done }) })
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.title !== "string" || !body.title.trim()) error(400, "title is required")
	try {
		const item = getTodoHandle().createItem({
			title: body.title,
			description: typeof body.description === "string" ? body.description : undefined,
			done: body.done === true,
			priority: typeof body.priority === "string" ? (body.priority as TodoPriority) : undefined,
			tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
			dependencyIds: Array.isArray(body.dependencyIds) ? (body.dependencyIds as number[]) : undefined,
			dueAt: isObject(body.dueAt) ? body.dueAt : body.dueAt === null ? null : undefined,
			metadata: isObject(body.metadata) ? body.metadata : undefined,
			sortOrder: typeof body.sortOrder === "number" ? body.sortOrder : undefined,
		})
		return json(item, { status: 201 })
	} catch (err) {
		error(400, errorMessage(err, "Invalid todo"))
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
