import { json, type RequestHandler } from "$lib/server/http-kit"
import { getAppHandle } from "$lib/server/core/app-db/index"

interface DeviceView {
	id: number
	label: string
	user: string
	pubkey: string
	createdAt: number
	lastSeen: number | null
	revoked: boolean
	hasFcmToken: boolean
}

function toView(device: ReturnType<ReturnType<typeof getAppHandle>["listDevices"]>[number]): DeviceView {
	return {
		id: device.id,
		label: device.label,
		user: device.user,
		pubkey: device.pubkey,
		createdAt: device.createdAt,
		lastSeen: device.lastSeen,
		revoked: device.revoked,
		hasFcmToken: device.fcmToken !== null,
	}
}

/** Paired devices (token is never exposed over the web API). */
export const GET: RequestHandler = () => {
	const devices = getAppHandle().listDevices()
	return json({ devices: devices.map(toView) })
}

/** Revoke ALL devices (the "lost everything" path; G3). */
export const POST: RequestHandler = () => {
	const count = getAppHandle().revokeAllDevices()
	return json({ revoked: count })
}
