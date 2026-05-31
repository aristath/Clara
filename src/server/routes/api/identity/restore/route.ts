import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { restoreIdentity } from "$lib/server/core/identity"
import { CLARA_SCOPE_ID } from "$lib/server/core/paths"
import { readJsonObjectBody } from "$lib/server/http"

export async function POST({ request, locals }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (body?.target !== "soul" && body?.target !== "user") error(400, "target must be 'soul' or 'user'")
	if (typeof body.version !== "number") error(400, "version must be a number")
	const key = body.target === "soul" ? CLARA_SCOPE_ID : locals.userId
	restoreIdentity(key, body.version)
	return json({ ok: true })
}
