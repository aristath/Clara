import { clientUuid } from "./client-id.js"
/** Permit replacement only after the original is known absent or copied durably. */
export function preserveBrowserRecord(key, raw, storage) {
	// A failed read does not prove absence, even if writes work later.
	if (raw === undefined) return false
	if (raw === null) return true
	try {
		const target = storage ?? sessionStorage
		target.setItem(key + ":recovery:" + clientUuid(), raw)
		return true
	} catch {
		return false
	}
}
/** Resume blocked journaling only after a fresh read and a durable recovery copy. */
export function recoverBrowserRecord(key, storage) {
	try {
		const target = storage ?? sessionStorage
		return preserveBrowserRecord(key, target.getItem(key), target)
	} catch {
		return false
	}
}
