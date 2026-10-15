import { getPhoneNotificationStore } from "$lib/server/phone-notifications/persistence"
import { prepareNotificationDeviceRevoke } from "$lib/server/phone-notifications/recovery"
import { getPhoneContactStore } from "$lib/server/phone-contacts/store"
import { prepareContactDeviceRevoke } from "$lib/server/phone-contacts/recovery"
import { prepareAutomationDeviceRevoke, finishAutomationDeviceRevoke } from "$lib/server/automations/phone-cleanup"
import { getAutomationStore } from "$lib/server/automations/store"
import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { getAppHandle } from "$lib/server/core/app-store/index"
import { runWithUserContext } from "$lib/server/core/users"
import { purgePhoneNotificationsForDevice } from "$lib/server/phone-notifications/store"
import { purgePhoneCalendarData } from "$lib/server/phone-calendar/sync"
import { purgePhoneContactsForDevice } from "$lib/server/phone-contacts/store"
import { purgePhoneContextForDevice } from "$lib/server/phone-context/store"
import { purgePhoneHealthForDevice } from "$lib/server/phone-health/store"

/** Revoke a single paired device (lost phone → the credential is dead). */
export const POST: RequestHandler = ({ params }) => {
	const id = Number(params.id)
	if (!Number.isInteger(id) || id <= 0) error(400, "Invalid device id")
	const device = getAppHandle().getDevice(id)
	if (!device) error(404, "Device not found")
	runWithUserContext(device.user, () => {
		prepareNotificationDeviceRevoke(getPhoneNotificationStore(), device.pubkey)
		prepareContactDeviceRevoke(getPhoneContactStore(), device.pubkey)
		prepareAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
	})
	const revoked = getAppHandle().revokeDevice(id)
	if (!revoked) error(500, "Revoke failed")
	runWithUserContext(device.user, () => {
		purgePhoneNotificationsForDevice(device.pubkey)
		purgePhoneCalendarData({ scope: "all" }, device.pubkey)
		purgePhoneContactsForDevice(device.pubkey)
		purgePhoneContextForDevice(device.pubkey)
		purgePhoneHealthForDevice(device.pubkey)
		finishAutomationDeviceRevoke(getAutomationStore(), device.pubkey)
	})
	return json({ ok: true, id })
}
