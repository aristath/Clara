import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { getEventHandle, type EventItemPatch, normalizeEventInput } from "$lib/server/events/store"
import { readJsonObjectBody } from "$lib/server/http"
import { errorMessage } from "@clara/shared"

function eventId(params: Record<string, string>): number {
	const id = Number(params.id)
	if (!Number.isInteger(id) || id <= 0) error(400, "invalid event id")
	return id
}

export async function GET({ params, request }: RequestEvent) {
	const item = getEventHandle().getItem(eventId(params))
	if (!item) error(404, "event not found")
	return json({ ...(await normalizeEventInput(item, request.signal)), id: item.id })
}

export async function PATCH({ params, request }: RequestEvent) {
	const id = eventId(params)
	const body = await readJsonObjectBody(request)
	const patch: EventItemPatch = {}
	if (typeof body.title === "string") patch.title = body.title
	if (typeof body.description === "string") patch.description = body.description
	if (typeof body.allDay === "boolean") patch.allDay = body.allDay
	if (isObject(body.at) || typeof body.at === "string") patch.at = body.at
	if (typeof body.duration === "string" || body.duration === null) patch.duration = body.duration
	if (isObject(body.metadata)) patch.metadata = body.metadata
	if (isObject(body.recurrence) || body.recurrence === null) patch.recurrence = body.recurrence
	for (const key of ["inclusionRules", "additionalDates", "excludedDates", "exclusionRules", "exceptions"] as const)
		if (Object.hasOwn(body, key)) Object.assign(patch, { [key]: body[key] })
	let item
	try {
		item = await getEventHandle().updateItem(id, patch)
	} catch (err) {
		error(400, errorMessage(err, "Invalid event"))
	}
	if (!item) error(404, "event not found")
	return json(item)
}

export function DELETE({ params }: RequestEvent) {
	const id = eventId(params)
	if (!getEventHandle().deleteItem(id)) error(404, "event not found")
	return json({ ok: true })
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
