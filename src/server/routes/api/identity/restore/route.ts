import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { restoreIdentity } from "$lib/server/core/identity"
import { readJsonObjectBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (body?.target !== "soul" && body?.target !== "user") error(400, "target must be 'soul' or 'user'")
	if (!Number.isSafeInteger(body.version) || (body.version as number) < 1)
		error(400, "version must be a positive integer")
	if (!Number.isSafeInteger(body.expectedVersion) || (body.expectedVersion as number) < 0)
		error(409, "Reload identity before restoring; a starting version is required")
	await restoreIdentity(body.target, body.version as number, body.expectedVersion as number)
	return json({ ok: true })
}
