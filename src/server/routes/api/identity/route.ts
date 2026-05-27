import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { loadIdentity, saveIdentity, type Identity } from "$lib/server/core/identity"
import { readJsonObjectBody } from "$lib/server/http"

export async function GET() {
	const identity = await loadIdentity()
	return json(identity)
}

export async function PUT({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body?.soul !== "string" || typeof body?.user !== "string") {
		error(400, "soul and user must be strings")
	}
	const identity: Identity = { soul: body.soul, user: body.user }
	await saveIdentity(identity)
	return json({ ok: true })
}
