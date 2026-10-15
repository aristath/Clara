import type { PipeWriteOp } from "@clara/pipe"
import {
	applyPhoneContactChanges,
	beginPhoneContactScan,
	configurePhoneContacts,
	finishPhoneContactScan,
	purgePhoneContactsForDevice,
	upsertPhoneContactBatch,
	getPhoneContactStore,
} from "./store"
import { persistContacts, ContactStorageError, recordPath } from "./files"
import { checkWriteKey, lookupWriteKey, recordWriteAck } from "../sync/write-keys"
import { trackContactWrite } from "./recovery"
interface Result {
	ok: boolean
	ref?: Record<string, unknown>
	error?: string
	retryable?: boolean
}
interface Receipt {
	key: string
	device: string | null
	createdAt: number
	result: Result
}
export function contactOperation(op: PipeWriteOp, payload: Record<string, unknown>, device?: string): Result {
	if (!device) return { ok: false, error: "device_identity_required" }
	switch (op) {
		case "phone.contact.configure": {
			const row = configurePhoneContacts(payload, device)
			return { ok: true, ref: { enabled: row.enabled, mode: row.collection_mode, fields: row.fields } }
		}
		case "phone.contact.scan.begin":
			return { ok: true, ref: beginPhoneContactScan(payload, device) }
		case "phone.contact.batch":
			return { ok: true, ref: upsertPhoneContactBatch(payload, device) }
		case "phone.contact.scan.finish":
			return { ok: true, ref: finishPhoneContactScan(payload, device) }
		case "phone.contact.changes":
			return { ok: true, ref: applyPhoneContactChanges(payload, device) }
		case "phone.contact.purge":
			if (payload.scope !== "all") return { ok: false, error: "contact_purge_scope_invalid" }
			return { ok: true, ref: purgePhoneContactsForDevice(device) }
		default:
			throw new Error("Unsupported contact operation")
	}
}
/** File mutation + original result commit together. SQL receipts are repaired from that proof. */
export function dispatchContactWrite(
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	key: string,
	device: string | undefined,
	onError: (error: unknown) => Result,
): Promise<Result> {
	return trackContactWrite(async () => {
		const hit = lookupWriteKey(key)
		if (hit.seen && hit.ack) return hit.ack as Result
		const store = getPhoneContactStore(),
			path = recordPath("receipts", key) + "/meta.json",
			saved = await persistContacts(() => store.files.read<Receipt>(path, true))
		if (hit.seen && !saved) return { ok: false, error: "idempotency_replay_corrupt", retryable: true }
		let result: Result
		if (saved && saved.createdAt >= Date.now() - 86400000) result = saved.result
		else {
			const createdAt = Date.now(),
				publish = (value: Result) => {
					store.files.write(path, { key, device: device ?? null, createdAt, result: value })
					return value
				}
			try {
				result = await persistContacts(() =>
					store.atomic(() => {
						const current = store.files.read<Receipt>(path, true)
						return current && current.createdAt >= Date.now() - 86400000
							? current.result
							: publish(contactOperation(op, payload, device))
					}),
				)
			} catch (error) {
				if (error instanceof ContactStorageError) throw error
				result = onError(error)
				await persistContacts(() => publish(result))
			}
		}
		checkWriteKey(key)
		recordWriteAck(key, result)
		return result
	})
}
