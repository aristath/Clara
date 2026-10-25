import { json, error, type RequestHandler } from "$lib/server/http-kit"
import { openDisplayChat } from "$lib/server/display/client"
export const POST: RequestHandler = async ({ request }) => {
	try {
		return json(await openDisplayChat(request))
	} catch (cause) {
		const status =
			cause && typeof cause === "object" && "status" in cause && typeof cause.status === "number"
				? cause.status
				: 400
		error(status, cause instanceof Error ? cause.message : "Unable to open conversation")
	}
}
