import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { listIdentityVersions, nextIdentityVersion } from "$lib/server/core/identity"

export function GET({ url }: RequestEvent) {
	const target = url.searchParams.get("target")
	if (target !== "soul" && target !== "user") error(400, "target must be 'soul' or 'user'")
	return json({ versions: listIdentityVersions(target), nextVersion: nextIdentityVersion(target) })
}
