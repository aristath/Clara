import type { PipeWriteOp } from "@clara/pipe"
import {
	upsertPhoneNotification,
	removePhoneNotification,
	configurePhoneNotificationHistory,
	purgePhoneNotificationHistory,
} from "./store"
import { completePhoneNotificationCommand } from "./commands"
import { getPhoneNotificationStore } from "./persistence"
import { persistIncomingNotifications, IncomingNotificationStorageError, recordPath } from "./files"
import { finishNotificationCleanup, type NotificationWriteReceipt, type NotificationWriteResult } from "./cleanup"
import { checkWriteKey, lookupWriteKey, recordWriteAck } from "../sync/write-keys"
import { trackNotificationWrite } from "./recovery"
export function notificationOperation(
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	device?: string,
): NotificationWriteResult {
	if (!device) return { ok: false, error: "device_identity_required" }
	switch (op) {
		case "phone.notification.upsert": {
			const row = upsertPhoneNotification(payload, device)
			return { ok: true, ref: { id: row.id, active: row.active === 1, updatedAt: row.updated_at } }
		}
		case "phone.notification.remove":
			return { ok: true, ref: { id: payload.id, removed: removePhoneNotification(payload, device) } }
		case "phone.notification.configure":
			return { ok: true, ref: configurePhoneNotificationHistory(payload, device) }
		case "phone.notification.purge":
			return { ok: true, ref: purgePhoneNotificationHistory(payload, device) }
		case "phone.notification.command.result":
			return { ok: true, ref: { completed: completePhoneNotificationCommand(payload, device) } }
		default:
			throw new Error("Unsupported notification operation")
	}
}
/** File mutation and its original result commit together before publishing SQL acknowledgments. */
export function dispatchNotificationWrite(
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	key: string,
	device: string | undefined,
	onError: (error: unknown) => NotificationWriteResult,
): Promise<NotificationWriteResult> {
	return trackNotificationWrite(async () => {
		const hit = lookupWriteKey(key)
		if (hit.seen && hit.ack) return hit.ack as NotificationWriteResult
		const store = getPhoneNotificationStore(),
			path = recordPath("receipts", key) + "/meta.json",
			saved = await persistIncomingNotifications(() => store.files.read<NotificationWriteReceipt>(path, true))
		if (hit.seen && !saved) return { ok: false, error: "idempotency_replay_corrupt", retryable: true }
		let result: NotificationWriteResult
		if (saved && saved.createdAt >= Date.now() - 86400000) result = saved.result
		else {
			const createdAt = Date.now(),
				publish = (value: NotificationWriteResult) => {
					store.files.write(path, {
						key,
						device: device ?? null,
						createdAt,
						result: value,
						cleanup: op === "phone.notification.purge" && value.ok,
					})
					return value
				}
			try {
				result = await persistIncomingNotifications(() =>
					store.atomic(() => {
						const current = store.files.read<NotificationWriteReceipt>(path, true)
						return current && current.createdAt >= Date.now() - 86400000
							? current.result
							: publish(notificationOperation(op, payload, device))
					}),
				)
			} catch (error) {
				if (error instanceof IncomingNotificationStorageError) throw error
				result = onError(error)
				await persistIncomingNotifications(() => publish(result))
			}
		}
		const receipt = await persistIncomingNotifications(() => store.files.read<NotificationWriteReceipt>(path, true))
		if (receipt) {
			const completed = await finishNotificationCleanup(store, receipt)
			result = completed.result
		}
		checkWriteKey(key)
		recordWriteAck(key, result)
		return result
	})
}
