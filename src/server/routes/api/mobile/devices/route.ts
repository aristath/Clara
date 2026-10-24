import { getAppHandle } from "$lib/server/core/app-store"
import { json, type RequestHandler } from "$lib/server/http-kit"
export const GET: RequestHandler = ({ locals }) => json({ devices: getAppHandle().listDevices(locals.userId) })
export const POST: RequestHandler = ({ locals }) => {
	const store = getAppHandle()
	const devices = store.listDevices(locals.userId).filter((device) => !device.revoked)
	for (const device of devices) store.revokeDevice(device.id)
	return json({ revoked: devices.length })
}
