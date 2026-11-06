import { domainQueryAsync } from "$lib/server/core/domain-client"
import { getEventHandle } from "$lib/server/events/store"
import { getTodoHandle } from "$lib/server/todos/store"
import type { RequestEvent } from "$lib/server/http-kit"

// Retained predecessor assertions now call the actual native HTTP handler.
// Explicit disposable stores let the tests continue to inject damaged records.
function route(method: string, resource: string, item = false) {
	return async (event: RequestEvent): Promise<Response> => {
		event.request.signal.throwIfAborted()
		const requestURL = event.url ?? new URL(event.request.url)
		const events = getEventHandle()
		const reply = await domainQueryAsync<unknown>({
			domain: "_test-http",
			method,
			path: `/api/${resource}${item ? `/${event.params.id}` : ""}${requestURL.search}`,
			raw: method === "POST" || method === "PATCH" ? await event.request.text() : "",
			stores: { events: events.files.root, handle: events.files.handle, todos: getTodoHandle().root },
		})
		if (reply.error !== undefined)
			throw Object.assign(new Error(reply.error), { status: reply.status, body: { message: reply.error } })
		return new Response(JSON.stringify(reply.result), {
			headers: { "Content-Type": "application/json" },
			status: method === "POST" && ["events", "todos"].includes(resource) ? 201 : 200,
		})
	}
}
export const todoGET = route("GET", "todos")
export const todoPOST = route("POST", "todos")
export const todoPATCH = route("PATCH", "todos", true)
export const calendarGET = route("GET", "calendar")
export const previewPOST = route("POST", "calendar/preview")

export const normalizePOST = route("POST", "calendar/normalize")
