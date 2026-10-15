import { getPhoneNotificationStore } from "$lib/server/phone-notifications/persistence"
import { prepareNotificationDeviceRevoke } from "$lib/server/phone-notifications/recovery"
import { getPhoneContactStore } from "$lib/server/phone-contacts/store"
import { prepareContactDeviceRevoke } from "$lib/server/phone-contacts/recovery"
import { prepareAutomationDeviceRevoke, finishAutomationDeviceRevoke } from "$lib/server/automations/phone-cleanup"
import { getAutomationStore } from "$lib/server/automations/store"
import { json, type RequestHandler } from "$lib/server/http-kit"
import { getAppHandle } from "$lib/server/core/app-store/index"
import { runWithUserContext } from "$lib/server/core/users"
import { purgePhoneNotificationsForDevice } from "$lib/server/phone-notifications/store"
import { purgePhoneCalendarData } from "$lib/server/phone-calendar/sync"
import { purgePhoneContactsForDevice } from "$lib/server/phone-contacts/store"
import { purgePhoneContextForDevice } from "$lib/server/phone-context/store"
import { purgePhoneHealthForDevice } from "$lib/server/phone-health/store"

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
	for (const device of devices)
		runWithUserContext(device.user, () => {
			prepareNotificationDeviceRevoke(getPhoneNotificationStore(), device.pubkey)
			prepareContactDeviceRevoke(getPhoneContactStore(), device.pubkey)
			prepareAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
		})
	const count = app.revokeAllDevices()
	for (const device of devices) {
		runWithUserContext(device.user, () => {
			purgePhoneNotificationsForDevice(device.pubkey)
			purgePhoneCalendarData({ scope: "all" }, device.pubkey)
			purgePhoneContactsForDevice(device.pubkey)
			purgePhoneContextForDevice(device.pubkey)
			purgePhoneHealthForDevice(device.pubkey)
			finishAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
		})
	}
	return json({ revoked: count })
}
