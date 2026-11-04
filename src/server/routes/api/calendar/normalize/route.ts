import { errorMessage } from "@clara/shared"
import { normalizeEventInput, type EventItemInput } from "$lib/server/events/model"
import { readJsonObjectBody } from "$lib/server/http"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

/** Pure normalization through the same engine used by event writes and reads. */
export async function POST({ request }: RequestEvent) {
	const input = await readJsonObjectBody(request)
	try {
		return json(await normalizeEventInput(input as unknown as EventItemInput, request.signal))
	} catch (cause) {
		error(400, errorMessage(cause, "Invalid event"))
	}
}
