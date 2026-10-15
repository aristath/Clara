import { existsSync, readdirSync } from "node:fs"
import { USERS_DIR } from "../core/paths"
import { runWithUserContext } from "../core/users"
import { getAppHandle } from "../core/app-store"
import { getPhoneContactStore, purgePhoneContactsForDevice, type PhoneContactStore } from "./store"
import { devicePath, recordPath } from "./files"
const pending = new Set<Promise<unknown>>()
let timer: ReturnType<typeof setInterval> | null = null
export function trackContactWrite<T>(fn: () => Promise<T>): Promise<T> {
	const promise = Promise.resolve().then(fn)
	pending.add(promise)
	void promise
		.finally(() => pending.delete(promise))
		.catch(() => {
			/* Caller owns failure. */
		})
	return promise
}
export function prepareContactDeviceRevoke(store: PhoneContactStore, device: string, at = Date.now()) {
	store.atomic(() => {
		const head = store.ensureDevice(device)
		store.files.write(`${devicePath(device)}/head.json`, {
			...head,
			revokeRequestedAt: head.revokeRequestedAt ?? at,
		})
	})
}
export function recoverContactUser(store: PhoneContactStore) {
	for (const head of store.heads())
		if (
			head.revokeRequestedAt &&
			getAppHandle()
				.listDevices(store.userId)
				.some((device) => device.pubkey === head.device_pubkey && device.revoked)
		)
			try {
				purgePhoneContactsForDevice(head.device_pubkey, store)
			} catch (error) {
				console.warn("Contact device cleanup deferred", head.device_pubkey, error)
			}
	for (const meta of store.files.metadata("receipts"))
		if (Number(meta.createdAt) < Date.now() - 86400000)
			store.files.remove(recordPath("receipts", String(meta.key)) + "/meta.json")
}
function recover() {
	if (!existsSync(USERS_DIR)) return
	for (const entry of readdirSync(USERS_DIR, { withFileTypes: true }))
		if (entry.isDirectory())
			try {
				runWithUserContext(entry.name, () => recoverContactUser(getPhoneContactStore(entry.name)))
			} catch (error) {
				console.warn("Phone contact recovery deferred", entry.name, error)
			}
}
export function startPhoneContactRecovery() {
	if (timer) return
	recover()
	timer = setInterval(recover, 3000)
	timer.unref()
}
export async function stopPhoneContactRecovery() {
	if (timer) clearInterval(timer)
	timer = null
	while (pending.size) await Promise.allSettled([...pending])
}
