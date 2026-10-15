import { existsSync, readdirSync } from "node:fs"
import { USERS_DIR } from "../core/paths"
import { runWithUserContext } from "../core/users"
import { getAppHandle } from "../core/app-store"
import { getAutomationStore } from "../automations/store"
import { getPhoneNotificationStore, type PhoneNotificationStore } from "./persistence"
import { purgePhoneNotificationsForDevice } from "./store"
import { devicePath, recordPath } from "./files"
import { finishNotificationCleanup, type NotificationWriteReceipt } from "./cleanup"
const pending = new Set<Promise<unknown>>()
let timer: ReturnType<typeof setInterval> | null = null,
	recovering = false
export function trackNotificationWrite<T>(fn: () => Promise<T>): Promise<T> {
	const promise = Promise.resolve().then(fn)
	pending.add(promise)
	void promise
		.finally(() => pending.delete(promise))
		.catch(() => {
			/* Caller owns failure. */
		})
	return promise
}
export function prepareNotificationDeviceRevoke(store: PhoneNotificationStore, device: string, at = Date.now()) {
	store.atomic(() => {
		const row = store.ensureDevice(device)
		store.files.write(`${devicePath(device)}/meta.json`, { ...row, revokeRequestedAt: row.revokeRequestedAt ?? at })
	})
}
export async function recoverNotificationUser(store: PhoneNotificationStore) {
	for (const key of store.devices())
		try {
			const row = store.device(key)!
			if (
				row.revokeRequestedAt &&
				getAppHandle()
					.listDevices(store.userId)
					.some((device) => device.pubkey === key && device.revoked)
			)
				purgePhoneNotificationsForDevice(key, store)
		} catch (error) {
			console.warn("Notification device cleanup deferred", key, error)
		}
	for (const meta of store.files.metadata("receipts"))
		try {
			const receipt = await finishNotificationCleanup(store, meta as unknown as NotificationWriteReceipt)
			if (!receipt.cleanup && receipt.createdAt < Date.now() - 86400000) {
				if (receipt.result.ref?.automationEvents !== undefined)
					getAutomationStore(store.userId).files.remove("effects", `notification-cleanup:${receipt.key}`)
				store.atomic(() => {
					const path = recordPath("receipts", receipt.key)
					store.files.remove(path + "/meta.json")
					store.files.cleanupRecord(path)
				})
			}
		} catch (error) {
			console.warn("Notification receipt recovery deferred", error)
		}
}
async function recover() {
	if (recovering || !existsSync(USERS_DIR)) return
	recovering = true
	try {
		await Promise.all(
			readdirSync(USERS_DIR, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) =>
					runWithUserContext(entry.name, async () => {
						try {
							await recoverNotificationUser(getPhoneNotificationStore(entry.name))
						} catch (error) {
							console.warn("Phone notification recovery deferred", entry.name, error)
						}
					}),
				),
		)
	} finally {
		recovering = false
	}
}
export function startPhoneNotificationRecovery() {
	if (timer) return
	void trackNotificationWrite(recover)
	timer = setInterval(() => void trackNotificationWrite(recover), 3000)
	timer.unref()
}
export async function stopPhoneNotificationRecovery() {
	if (timer) clearInterval(timer)
	timer = null
	while (pending.size) await Promise.allSettled([...pending])
}
