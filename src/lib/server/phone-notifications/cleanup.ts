import { getAutomationStore } from "../automations/store"
import { persistAutomation } from "../automations/files"
import { purgeAutomationEventObservations } from "../automations/event-outbox"
import type { PhoneNotificationStore } from "./persistence"
import { persistIncomingNotifications, recordPath } from "./files"
export interface NotificationWriteResult {
	ok: boolean
	ref?: Record<string, unknown>
	error?: string
	retryable?: boolean
}
export interface NotificationWriteReceipt {
	key: string
	device: string | null
	createdAt: number
	result: NotificationWriteResult
	cleanup?: boolean
}
/** Notification files are committed first; automation cleanup retains its original result separately. */
export async function finishNotificationCleanup(
	store: PhoneNotificationStore,
	receipt: NotificationWriteReceipt,
): Promise<NotificationWriteReceipt> {
	if (!receipt.cleanup || !receipt.device) return receipt
	const automation = getAutomationStore(store.userId),
		id = `notification-cleanup:${receipt.key}`
	const result = await persistAutomation(() =>
		automation.atomic(() => {
			const saved = automation.files.read<{ result: NotificationWriteResult }>("effects", id)
			if (saved) return saved.result
			const count = purgeAutomationEventObservations(automation, receipt.device!, new Set(["notifications"]))
			const result: NotificationWriteResult = {
				ok: true,
				ref: { ...receipt.result.ref, automationEvents: count },
			}
			automation.files.put(
				"effects",
				id,
				{ id, kind: "notification-cleanup", createdAt: receipt.createdAt, result },
				["result"],
			)
			return result
		}),
	)
	const completed = { ...receipt, result, cleanup: false }
	await persistIncomingNotifications(() =>
		store.files.write(recordPath("receipts", receipt.key) + "/meta.json", completed),
	)
	return completed
}
