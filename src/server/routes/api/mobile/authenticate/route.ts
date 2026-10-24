import { readJsonObjectBody } from "$lib/server/http"
import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { loadProfiles } from "$lib/server/core/users"
import { getAppHandle } from "$lib/server/core/app-store"
import { finishDeviceAuthentication } from "$lib/server/mobile/access"

export const POST: RequestHandler = async ({ request }) => {
	const result = finishDeviceAuthentication(await readJsonObjectBody(request))
	if (!(await loadProfiles()).some((profile) => profile.id === result.userId)) {
		for (const device of getAppHandle().listDevices(result.userId)) getAppHandle().revokeDevice(device.id)
		error(401, "The paired profile is unavailable. Scan a new pairing code.")
	}
	return json(result, { headers: { "Cache-Control": "no-store" } })
}
