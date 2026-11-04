import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { getTodoHandle, type TodoPriority } from "$lib/server/todos/store"
import { readJsonObjectBody } from "$lib/server/http"
import { calendarQuery } from "$lib/server/events/engine"
import type { TodoDateParts } from "$lib/server/todos/store"
import { errorMessage } from "@clara/shared"

export async function GET({ url, request }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	const doneParam = url.searchParams.get("done")
	if (doneParam !== null && doneParam !== "true" && doneParam !== "false") error(400, "done must be true or false")
	const archivedParam = url.searchParams.get("archived")
	if (archivedParam !== null && !["true", "false", "all"].includes(archivedParam))
		error(400, "archived must be true, false, or all")
	const done = doneParam === null ? undefined : doneParam === "true"
	const archived =
		archivedParam === null || archivedParam === "false" ? false : archivedParam === "true" ? true : "all"
	try {
		const page = getTodoHandle().queryPage({
			query,
			displayQuery: url.searchParams.get("display_q") ?? undefined,
			done,
			archived,
			limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
			cursor: url.searchParams.get("cursor") ?? undefined,
		})
		const related = new Map<number, ReturnType<ReturnType<typeof getTodoHandle>["getItem"]>>()
		if (url.searchParams.get("related") === "1") {
			const seen = new Set(page.items.map((item) => item.id))
			const pending = page.items.flatMap((item) => item.dependencyIds)
			while (pending.length) {
				const id = pending.pop()!
				if (seen.has(id)) continue
				seen.add(id)
				try {
					const dependency = getTodoHandle().getItem(id)
					if (dependency) {
						related.set(id, dependency)
						pending.push(...dependency.dependencyIds)
					} else page.warnings.push(`Dependency ${id} is unavailable`)
				} catch {
					page.warnings.push(`Dependency ${id} is unavailable`)
				}
			}
		}
		const dated = [...page.items, ...related.values()].filter((item) => item?.dueAt)
		if (dated.length) {
			const result = await calendarQuery<{ events: { id: number; at: TodoDateParts }[]; warnings?: string[] }>(
				{
					operation: "normalizeEvents",
					query: { events: dated.map((item) => ({ id: item!.id, title: item!.title, at: item!.dueAt })) },
				},
				request.signal,
			)
			const dates = new Map(result.events.map((item) => [item.id, item.at]))
			for (const item of dated) item!.dueAt = dates.get(item!.id) ?? null
			page.warnings.push(...(result.warnings ?? []))
		}
		return json({
			todos: page.items,
			nextCursor: page.nextCursor,
			warnings: page.warnings,
			related: [...related.values()],
		})
	} catch (cause) {
		error(400, errorMessage(cause, "Unable to list todos"))
	}
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.title !== "string" || !body.title.trim()) error(400, "title is required")
	try {
		const item = await getTodoHandle().createItem({
			requestId: typeof body.requestId === "string" ? body.requestId : undefined,
			title: body.title,
			description: typeof body.description === "string" ? body.description : undefined,
			done: body.done === true,
			priority: typeof body.priority === "string" ? (body.priority as TodoPriority) : undefined,
			tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
			dependencyIds: Array.isArray(body.dependencyIds) ? (body.dependencyIds as number[]) : undefined,
			dueAt:
				isObject(body.dueAt) || typeof body.dueAt === "string"
					? body.dueAt
					: body.dueAt === null
						? null
						: undefined,
			metadata: isObject(body.metadata) ? body.metadata : undefined,
			sortOrder: typeof body.sortOrder === "number" ? body.sortOrder : undefined,
			archived: body.archived === true,
			recurrence: isObject(body.recurrence) ? body.recurrence : body.recurrence === null ? null : undefined,
		})
		return json(item, { status: 201 })
	} catch (err) {
		error(400, errorMessage(err, "Invalid todo"))
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
