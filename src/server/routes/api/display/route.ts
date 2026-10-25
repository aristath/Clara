import { json, error, type RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { attention, displayStatus, setDisplay } from "$lib/server/display/client"
export const GET: RequestHandler = async ({ request }) => json(await displayStatus(request.signal))
export const POST: RequestHandler = async ({ request }) => {
	const { action, ...args } = await readJsonObjectBody(request)
	try {
		if (action === "display") return json(await setDisplay(args, request.signal))
		if (action === "attention") return json(await attention(args, request.signal))
		error(400, "action must be display or attention")
	} catch (cause) {
		error(400, cause instanceof Error ? cause.message : "Phone operation failed")
	}
}
