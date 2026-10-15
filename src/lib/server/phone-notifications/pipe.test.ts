import { randomUUID } from "node:crypto"
import { beforeEach, afterEach, it, expect, vi } from "vitest"
import { getUserStateHandle } from "../core/user-db"
import { dispatchPipeWrite } from "../edge/bridge"
import * as receipts from "../sync/write-keys"
import { getPhoneNotificationStore } from "./persistence"
import { closeIncomingNotificationFiles } from "./files"
import { runWithUserContext } from "../core/users"
import { getAutomationStore } from "../automations/store"
import { enqueueAutomationEvent, hasAutomationEvent } from "../automations/event-outbox"
import { recoverNotificationUser } from "./recovery"
const device = "device-a-public-key",
	id = "8eb4de64-8725-4d4b-8855-0ea8f96c7921"
const capture = {
	id,
	lifecycle: "posted",
	packageName: "org.example.chat",
	appName: "Chat",
	title: "Alex",
	text: "private",
	clearable: true,
	postedAt: 1000,
	observedAt: 1100,
}
let user: string
const write = (op: Parameters<typeof dispatchPipeWrite>[1], payload: Record<string, unknown>, key: string) =>
	dispatchPipeWrite(user, op, payload, key, device)
beforeEach(() => {
	user = `incoming-pipe-${randomUUID().slice(0, 8)}`
	getUserStateHandle(user)
})
afterEach(() => {
	vi.restoreAllMocks()
	getUserStateHandle(user).db.close()
	closeIncomingNotificationFiles()
})
it("repairs a failed SQL acknowledgment from file proof without duplicating lifecycle events", async () => {
	vi.spyOn(receipts, "recordWriteAck").mockImplementationOnce(() => {
		throw new Error("SQL unavailable")
	})
	await expect(write("phone.notification.upsert", capture, "notification-upsert-01")).rejects.toThrow(
		"SQL unavailable",
	)
	expect(await write("phone.notification.upsert", {}, "notification-upsert-01")).toEqual({
		ok: true,
		ref: { id, active: true, updatedAt: 1100 },
	})
	expect(getPhoneNotificationStore(user).metadata("events", device)).toHaveLength(1)
	expect(
		getUserStateHandle(user).db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'phone_notif%'").all(),
	).toEqual([])
})
it("returns one original outcome for concurrent removal replays", async () => {
	await write("phone.notification.upsert", capture, "notification-upsert-01")
	const results = await Promise.all(
		Array.from({ length: 3 }, () =>
			write("phone.notification.remove", { id, removedAt: 1200, reason: 1 }, "notification-remove-01"),
		),
	)
	expect(results).toEqual(Array.from({ length: 3 }, () => ({ ok: true, ref: { id, removed: true } })))
	expect(getPhoneNotificationStore(user).metadata("events", device)).toHaveLength(2)
})
it("recovers interrupted automation privacy cleanup without redoing the file purge or losing its original counts", async () => {
	await write("phone.notification.upsert", capture, "notification-upsert-01")
	const automation = getAutomationStore(user)
	enqueueAutomationEvent(
		automation,
		{
			id: "notification-event",
			kind: "notification",
			devicePubkey: device,
			occurredAt: 1000,
			payload: { text: "private" },
			observation: {
				schemaVersion: 1,
				observedAt: 1100,
				sourceEventId: "original-event",
				deletionPolicy: "category_purge",
				source: "android.notification_listener",
				sensitivity: "personal",
				deletionCategory: "notifications",
				retentionDays: 30,
			},
		},
		1100,
	)
	vi.spyOn(automation.files, "put").mockImplementationOnce(() => {
		throw new Error("automation save interrupted")
	})
	await expect(write("phone.notification.purge", { scope: "all" }, "notification-purge-01")).rejects.toThrow(
		"automation save interrupted",
	)
	expect(getPhoneNotificationStore(user).metadata("items", device)).toEqual([])
	expect(hasAutomationEvent(automation, "notification-event")).toBe(true)
	await runWithUserContext(user, () => recoverNotificationUser(getPhoneNotificationStore()))
	expect(await write("phone.notification.purge", { scope: "all" }, "notification-purge-01")).toEqual({
		ok: true,
		ref: { deleted: 1, automationEvents: 1 },
	})
	expect(hasAutomationEvent(automation, "notification-event")).toBe(false)
})
it("keeps malformed input atomic and replays its original validation failure", async () => {
	const result = await write("phone.notification.upsert", { ...capture, observedAt: -1 }, "notification-invalid-01")
	expect(result).toMatchObject({ ok: false, error: "notification_observed_at_invalid" })
	expect(await write("phone.notification.upsert", capture, "notification-invalid-01")).toEqual(result)
	expect(getPhoneNotificationStore(user).metadata("items", device)).toEqual([])
})
