import { mkdtempSync, writeFileSync, rmSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { beforeEach, afterEach, it, expect, vi } from "vitest"
import * as records from "../files/records"
import { subscribeSyncAvailable } from "../sync/change-signal"
import { createPhoneNotificationStore, notificationRecordPath } from "./persistence"
import { upsertPhoneNotification, purgePhoneNotificationHistory, configurePhoneNotificationHistory } from "./store"
import { queuePhoneNotificationCommand, pendingPhoneNotificationCommands } from "./commands"
import {
	closeIncomingNotificationFiles,
	PendingIncomingNotificationSave,
	IncomingNotificationFiles,
	IncomingNotificationStorageError,
	persistIncomingNotifications,
} from "./files"
import { searchPhoneNotifications } from "../tools/phone-notifications"
const device = "device-a-public-key",
	other = "device-b-public-key",
	id = "8eb4de64-8725-4d4b-8855-0ea8f96c7921"
const capture = (text = "Old") => ({
	id,
	lifecycle: "posted",
	packageName: "org.example.chat",
	appName: "Chat",
	title: "Alex",
	text,
	contentIntent: true,
	clearable: true,
	postedAt: 1000,
	observedAt: 1100,
})
let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-incoming-files-test-"))
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
	closeIncomingNotificationFiles()
	rmSync(root, { recursive: true, force: true })
})
it("keeps current snapshots and event counts consistent through interrupted saves and restart while another device continues", () => {
	const store = createPhoneNotificationStore(root)
	upsertPhoneNotification(capture(), device, store)
	const write = records.writeCopies
	let fail = true
	vi.spyOn(records, "writeCopies").mockImplementation((path, value) => {
		if (fail && path === join(root, notificationRecordPath("items", device, id), "meta.json"))
			throw new Error("disk offline")
		write(path, value)
	})
	expect(() => upsertPhoneNotification({ ...capture("New"), observedAt: 1200 }, device, store)).toThrow(
		PendingIncomingNotificationSave,
	)
	expect(JSON.parse(store.item(device, id)!.payload_json)).toMatchObject({ text: "Old" })
	expect(store.metadata("events", device)).toHaveLength(1)
	upsertPhoneNotification(capture("Other"), other, store)
	expect(store.item(other, id)).not.toBeNull()
	fail = false
	closeIncomingNotificationFiles(root)
	const restarted = createPhoneNotificationStore(root)
	expect(JSON.parse(restarted.item(device, id)!.payload_json)).toMatchObject({ text: "New" })
	expect(restarted.metadata("events", device)).toHaveLength(2)
	expect(new Set(restarted.metadata("events").map((row) => row.event_id)).size).toBe(3)
})
it("recovers a damaged payload, erases its private copies on purge, and refuses missing records as empty history", () => {
	const store = createPhoneNotificationStore(root)
	upsertPhoneNotification(capture("private"), device, store)
	const path = join(root, notificationRecordPath("items", device, id), "body.json")
	writeFileSync(path, "damaged private")
	expect(store.item(device, id)?.payload_json).toContain("private")
	expect(readdirSync(join(path, "..")).some((name) => name.endsWith(".damaged"))).toBe(true)
	purgePhoneNotificationHistory({ scope: "all" }, device, store)
	expect(readdirSync(join(root, notificationRecordPath("items", device, id), "..")).length).toBe(0)
	upsertPhoneNotification(capture(), device, store)
	rmSync(join(root, notificationRecordPath("items", device, id)), { recursive: true })
	closeIncomingNotificationFiles(root)
	expect(() => createPhoneNotificationStore(root).metadata("items", device)).toThrow(IncomingNotificationStorageError)
})
it("retains the accepted command and its original ID while retrying a save and emits phone sync hints", async () => {
	vi.useFakeTimers()
	const store = createPhoneNotificationStore(root)
	upsertPhoneNotification(capture(), device, store)
	const signals: string[][] = [],
		unsubscribe = subscribeSyncAvailable((signal) => signals.push([...signal.entities]))
	const write = records.writeCopies
	let fail = true,
		calls = 0
	vi.spyOn(records, "writeCopies").mockImplementation((path, value) => {
		if (fail && path.includes("/commands/")) throw new Error("temporary disk failure")
		write(path, value)
	})
	const pending = persistIncomingNotifications(() => {
		calls++
		return queuePhoneNotificationCommand({ notificationId: id, action: "dismiss" }, 1200, store)
	})
	fail = false
	await vi.advanceTimersByTimeAsync(3000)
	const result = await pending
	expect(calls).toBe(1)
	expect(pendingPhoneNotificationCommands(device, 1300, store)[0]?.id).toBe(result.id)
	expect(store.metadata("commands", device)).toHaveLength(1)
	expect(signals.some((entities) => entities.includes("phoneCommands"))).toBe(true)
	unsubscribe()
})
it("queries a substantial history through metadata and opens only the returned payloads", () => {
	const store = createPhoneNotificationStore(root)
	store.atomic(() => {
		for (let index = 0; index < 400; index++)
			upsertPhoneNotification(
				{
					...capture(index < 2 ? "needle " + "x".repeat(90000) : "ordinary"),
					id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
					observedAt: 2000 + index,
				},
				device,
				store,
			)
	})
	const read = vi.spyOn(records, "readCopies")
	expect(searchPhoneNotifications({ query: "needle", limit: 2 }, store)).toHaveLength(2)
	expect(read.mock.calls.filter(([path]) => path.endsWith("/body.json"))).toHaveLength(2)
	configurePhoneNotificationHistory({ retentionDays: 3650 }, other, 3000, store)
	const writer = new IncomingNotificationFiles(root)
	expect(() => writer.ensure()).toThrow("live writer")
	writer.close()
}, 15000)
