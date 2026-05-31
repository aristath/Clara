import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { getEventHandle, type JsonObject } from "$lib/server/events/store"
import { readJsonObjectBody } from "$lib/server/http"
import { errorMessage } from "$lib/errors"

export async function GET({ url }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	return json({ events: getEventHandle().queryItems({ query }) })
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.title !== "string" || !body.title.trim()) error(400, "title is required")
	if (!body.at || typeof body.at !== "object") error(400, "at (date) is required")
	try {
		const item = getEventHandle().createItem({
			title: body.title,
			description: typeof body.description === "string" ? body.description : undefined,
			allDay: body.allDay === true,
			at: body.at as JsonObject,
			duration: typeof body.duration === "string" ? body.duration : undefined,
			metadata: isObject(body.metadata) ? (body.metadata as JsonObject) : undefined,
			recurrence: isObject(body.recurrence) ? (body.recurrence as JsonObject) : undefined,
		})
		return json(item, { status: 201 })
	} catch (err) {
		error(400, errorMessage(err, "Invalid event"))
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
