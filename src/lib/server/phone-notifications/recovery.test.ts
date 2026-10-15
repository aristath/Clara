import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach, it, expect, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import { createPhoneNotificationStore, getPhoneNotificationStore } from "./persistence"
import { upsertPhoneNotification, configurePhoneNotificationHistory } from "./store"
import { queuePhoneNotificationCommand } from "./commands"
import { prepareNotificationDeviceRevoke, recoverNotificationUser } from "./recovery"
import { closeIncomingNotificationFiles, devicePath } from "./files"
const registry = vi.hoisted(() => ({ devices: vi.fn() }))
vi.mock("../core/app-store", () => ({ getAppHandle: () => ({ listDevices: registry.devices }) }))
const device = "device-a-public-key",
	other = "device-b-public-key",
	id = "8eb4de64-8725-4d4b-8855-0ea8f96c7921"
const capture = {
	id,
	lifecycle: "posted",
	packageName: "org.example.chat",
	appName: "Chat",
	text: "private",
	clearable: true,
	postedAt: 1000,
	observedAt: 1100,
}
let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-incoming-recovery-test-"))
	registry.devices.mockReturnValue([])
})
afterEach(() => {
	vi.restoreAllMocks()
	closeIncomingNotificationFiles()
	rmSync(root, { recursive: true, force: true })
})
it("recovers revocation after restart while preserving another device's history and pending decisions", async () => {
	const store = createPhoneNotificationStore(root, undefined, "owner")
	for (const key of [device, other]) {
		upsertPhoneNotification(capture, key, store)
		configurePhoneNotificationHistory({ retentionDays: 90 }, key, 1150, store)
		queuePhoneNotificationCommand({ notificationId: id, devicePubkey: key, action: "dismiss" }, 1200, store)
	}
	prepareNotificationDeviceRevoke(store, device, 1300)
	await recoverNotificationUser(store)
	expect(store.metadata("commands", device)).toHaveLength(1)
	closeIncomingNotificationFiles(root)
	registry.devices.mockReturnValue([{ pubkey: device, revoked: true }])
	const restarted = createPhoneNotificationStore(root, undefined, "owner")
	await recoverNotificationUser(restarted)
	expect(restarted.metadata("items", device)).toEqual([])
	expect(restarted.metadata("commands", device)).toEqual([])
	expect(restarted.metadata("events", device)).toEqual([])
	expect(restarted.preferences(device)).toBeNull()
	expect(restarted.metadata("commands", other)).toHaveLength(1)
	expect(restarted.item(other, id)?.payload_json).toContain("private")
	expect(registry.devices).toHaveBeenCalledWith("owner")
})
it("continues another device's cleanup when one device's records are unreadable", async () => {
	const store = createPhoneNotificationStore(root, undefined, "owner")
	upsertPhoneNotification(capture, device, store)
	upsertPhoneNotification(capture, other, store)
	prepareNotificationDeviceRevoke(store, other, 1300)
	const path = join(root, devicePath(device), "meta.json")
	writeFileSync(path, "damaged")
	writeFileSync(path + ".bak", "damaged")
	registry.devices.mockReturnValue([{ pubkey: other, revoked: true }])
	vi.spyOn(console, "warn").mockImplementation(() => {
		/* Expected damaged-device warning. */
	})
	await recoverNotificationUser(store)
	expect(store.metadata("items", other)).toEqual([])
})
it("uses the correct explicit or current user's file store", () => {
	const first = `incoming-${randomUUID().slice(0, 8)}`,
		second = `incoming-${randomUUID().slice(0, 8)}`
	const a = runWithUserContext(first, () => getPhoneNotificationStore()),
		b = runWithUserContext(second, () => getPhoneNotificationStore())
	upsertPhoneNotification(capture, device, a)
	expect(b.item(device, id)).toBeNull()
	expect(runWithUserContext(second, () => getPhoneNotificationStore(first))).toBe(a)
	expect(runWithUserContext(first, () => getPhoneNotificationStore()).item(device, id)).not.toBeNull()
})
