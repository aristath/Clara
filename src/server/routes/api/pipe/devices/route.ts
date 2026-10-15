import { json, type RequestHandler } from "$lib/server/http-kit"
import { getAppHandle } from "$lib/server/core/app-store/index"
import { runWithUserContext } from "$lib/server/core/users"
import { purgePhoneNotificationsForDevice } from "$lib/server/phone-notifications/store"
import { purgePhoneCalendarData } from "$lib/server/phone-calendar/sync"
import { purgePhoneContactsForDevice } from "$lib/server/phone-contacts/store"
import { purgePhoneContextForDevice } from "$lib/server/phone-context/store"
import { purgePhoneHealthForDevice } from "$lib/server/phone-health/store"
import { purgePhoneAutomationObservationsForDevice } from "$lib/server/automations/event-outbox"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { revokeAutomationLocalGrantsForDevice } from "$lib/server/automations/local-grants"

interface DeviceView {
	id: number
	label: string
	user: string
	pubkey: string
	createdAt: number
	lastSeen: number | null
	revoked: boolean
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
	}
}

/** Paired devices (token is never exposed over the web API). */
export const GET: RequestHandler = () => {
	const devices = getAppHandle().listDevices()
	return json({ devices: devices.map(toView) })
}

/** Revoke ALL devices (the "lost everything" path; G3). */
export const POST: RequestHandler = () => {
	const app = getAppHandle()
	const devices = app.listDevices().filter((device) => !device.revoked)
	const count = app.revokeAllDevices()
	for (const device of devices) {
		runWithUserContext(device.user, () => {
			purgePhoneNotificationsForDevice(device.pubkey)
			purgePhoneCalendarData({ scope: "all" }, device.pubkey)
			purgePhoneContactsForDevice(device.pubkey)
			purgePhoneContextForDevice(device.pubkey)
			purgePhoneHealthForDevice(device.pubkey)
			purgePhoneAutomationObservationsForDevice(getUserStateHandle().db, device.pubkey)
			revokeAutomationLocalGrantsForDevice(getUserStateHandle().db, device.pubkey)
		})
	}
	return json({ revoked: count })
}
