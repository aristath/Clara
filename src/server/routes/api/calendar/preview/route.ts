import { errorMessage } from "@clara/shared"
import { calendarQuery } from "$lib/server/events/engine"
import { readJsonObjectBody } from "$lib/server/http"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

/** Preview uses the same date engine as persisted events and the scheduler. */
export async function POST({ request }: RequestEvent) {
	const input = await readJsonObjectBody(request)
	try {
		let duration = input.duration ?? ""
		if (input.endAt !== undefined) {
			const result = await calendarQuery<{ duration: string }>(
				{
					operation: "durationBetween",
					from: input.at,
					to: input.endAt,
					allDay: input.allDay === true,
				},
				request.signal,
			)
			duration = result.duration
		}
		const rows = await calendarQuery<Record<string, unknown>[]>(
			{
				operation: "bounds",
				events: [
					{
						id: 0,
						title: "Event preview",
						at: input.at,
						duration,
						allDay: input.allDay === true,
					},
				],
			},
			request.signal,
		)
		return json(rows[0])
	} catch (cause) {
		error(400, errorMessage(cause, "Invalid event date"))
	}
}
