import { getAppHandle } from "$lib/server/core/app-store"
import { error, json, type RequestHandler } from "$lib/server/http-kit"
export const POST: RequestHandler = ({ params, locals }) => {
	const store = getAppHandle(),
		id = Number(params.id)
	const device = Number.isSafeInteger(id) ? store.getDevice(id) : null
	if (device?.user !== locals.userId) error(404, "Paired device not found")
	store.revokeDevice(id)
	return json({ ok: true, id })
}
