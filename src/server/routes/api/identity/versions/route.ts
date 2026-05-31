import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { listIdentityVersions } from "$lib/server/core/identity"
import { CLARA_SCOPE_ID } from "$lib/server/core/paths"

export async function GET({ url, locals }: RequestEvent) {
	const target = url.searchParams.get("target")
	if (target !== "soul" && target !== "user") error(400, "target must be 'soul' or 'user'")
	const key = target === "soul" ? CLARA_SCOPE_ID : locals.userId
	return json({ versions: listIdentityVersions(key) })
}
