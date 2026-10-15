import { error, json, type RequestHandler } from "$lib/server/http-kit"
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

/** Revoke a single paired device (lost phone → the credential is dead). */
export const POST: RequestHandler = ({ params }) => {
	const id = Number(params.id)
	if (!Number.isInteger(id) || id <= 0) error(400, "Invalid device id")
	const device = getAppHandle().getDevice(id)
	if (!device) error(404, "Device not found")
	const revoked = getAppHandle().revokeDevice(id)
	if (!revoked) error(500, "Revoke failed")
	runWithUserContext(device.user, () => {
		purgePhoneNotificationsForDevice(device.pubkey)
		purgePhoneCalendarData({ scope: "all" }, device.pubkey)
		purgePhoneContactsForDevice(device.pubkey)
		purgePhoneContextForDevice(device.pubkey)
		purgePhoneHealthForDevice(device.pubkey)
		purgePhoneAutomationObservationsForDevice(getUserStateHandle().db, device.pubkey)
		revokeAutomationLocalGrantsForDevice(getUserStateHandle().db, device.pubkey)
	})
	return json({ ok: true, id })
}
