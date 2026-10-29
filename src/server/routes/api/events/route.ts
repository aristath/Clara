import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { getEventHandle, type EventItemInput, type DateInput } from "$lib/server/events/store"
import { readJsonObjectBody } from "$lib/server/http"
import { calendarQuery } from "$lib/server/events/engine"
import { errorMessage } from "@clara/shared"

export async function GET({ url, request }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	const snapshot = getEventHandle().queryItemsResult({ query })
	const result = await calendarQuery<{ events: unknown[]; warnings?: string[] }>(
		{ operation: "normalizeEvents", query: { events: snapshot.items } },
		request.signal,
	)
	return json({ events: result.events, warnings: [...snapshot.warnings, ...(result.warnings ?? [])] })
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.title !== "string" || !body.title.trim()) error(400, "title is required")
	if (!body.at) error(400, "at (date) is required")
	try {
		const item = await getEventHandle().createItem({
			title: body.title,
			description: typeof body.description === "string" ? body.description : undefined,
			allDay: body.allDay === true,
			at: body.at as DateInput,
			duration: typeof body.duration === "string" ? body.duration : undefined,
			metadata: isObject(body.metadata) ? body.metadata : undefined,
			recurrence: isObject(body.recurrence) ? body.recurrence : undefined,
			inclusionRules: body.inclusionRules as EventItemInput["inclusionRules"],
			additionalDates: body.additionalDates as EventItemInput["additionalDates"],
			excludedDates: body.excludedDates as EventItemInput["excludedDates"],
			exclusionRules: body.exclusionRules as EventItemInput["exclusionRules"],
			exceptions: body.exceptions as EventItemInput["exceptions"],
		})
		return json(item, { status: 201 })
	} catch (err) {
		error(400, errorMessage(err, "Invalid event"))
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
