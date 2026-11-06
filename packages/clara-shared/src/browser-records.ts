import { clientUuid } from "./client-id"

/** Permit replacement only after the original is known absent or copied durably. */
export function preserveBrowserRecord(
	key: string,
	raw: string | null | undefined,
	storage?: Pick<Storage, "setItem">,
): boolean {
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
export function recoverBrowserRecord(key: string, storage?: Pick<Storage, "getItem" | "setItem">): boolean {
	try {
		const target = storage ?? sessionStorage
		return preserveBrowserRecord(key, target.getItem(key), target)
	} catch {
		return false
	}
}
