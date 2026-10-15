import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runWithUserContext } from "../core/users"
import {
	createPhoneContactStore,
	getPhoneContactStore,
	configurePhoneContacts,
	beginPhoneContactScan,
	upsertPhoneContactBatch,
	finishPhoneContactScan,
} from "./store"
import { closeContactFiles, devicePath } from "./files"
import { prepareContactDeviceRevoke, recoverContactUser } from "./recovery"
const registry = vi.hoisted(() => ({ devices: vi.fn() }))
vi.mock("../core/app-store", () => ({ getAppHandle: () => ({ listDevices: registry.devices }) }))
const device = "phone-device-key-a-1234",
	other = "phone-device-key-b-1234",
	scan = "11111111-1111-4111-8111-111111111111",
	id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-contact-recovery-"))
	registry.devices.mockReturnValue([])
})
afterEach(() => {
	vi.restoreAllMocks()
	closeContactFiles()
	rmSync(root, { recursive: true, force: true })
})
function published(key: string, store = createPhoneContactStore(root, undefined, "owner")) {
	configurePhoneContacts({ enabled: true, mode: "all", fields: [] }, key, 1000, store)
	beginPhoneContactScan({ scanId: scan }, key, 1100, store)
	upsertPhoneContactBatch(
		{
			scanId: scan,
			batchIndex: 0,
			contacts: [
				{
					id,
					schemaVersion: 1,
					providerFingerprint: "a".repeat(64),
					displayName: "Alex",
					sourceUpdatedAt: 1000,
					observedAt: 1100,
				},
			],
		},
		key,
		1200,
		store,
	)
	finishPhoneContactScan({ scanId: scan, batchCount: 1, contactCount: 1 }, key, 1300, store)
	return store
}
it("resumes revocation cleanup after restart only after the registry proves revocation", () => {
	const store = published(device)
	published(other, store)
	store.savePerson({
		id: "person",
		display_name: "Alex",
		relationship: null,
		aliases_json: "[]",
		notes: null,
		created_at: 1000,
		updated_at: 1000,
	})
	store.saveLink({ record_key: `${device}:${id}`, person_id: "person", linked_by: "user", linked_at: 1300 })
	prepareContactDeviceRevoke(store, device, 1400)
	recoverContactUser(store)
	expect(store.contact(device, id)).not.toBeNull()
	closeContactFiles(root)
	registry.devices.mockReturnValue([{ pubkey: device, revoked: true }])
	const restarted = createPhoneContactStore(root, undefined, "owner")
	recoverContactUser(restarted)
	expect(restarted.contact(device, id)).toBeNull()
	expect(restarted.preferences(device)).toBeNull()
	expect(restarted.scans(device)).toEqual([])
	expect(restarted.link(`${device}:${id}`)).toBeNull()
	expect(restarted.person("person")?.display_name).toBe("Alex")
	expect(restarted.contact(other, id)).not.toBeNull()
	expect(registry.devices).toHaveBeenCalledWith("owner")
})
it("isolates unreadable device recovery from another device's privacy cleanup", () => {
	const store = published(device)
	published(other, store)
	prepareContactDeviceRevoke(store, other, 1400)
	const head = join(root, devicePath(device), "head.json")
	writeFileSync(head, "broken")
	writeFileSync(head + ".bak", "broken")
	registry.devices.mockReturnValue([{ pubkey: other, revoked: true }])
	vi.spyOn(console, "warn").mockImplementation(() => {
		/* Expected unreadable device warning. */
	})
	recoverContactUser(store)
	expect(store.contact(other, id)).toBeNull()
})
it("resolves stores from each explicit/current user instead of the first caller", () => {
	const first = `contacts-${randomUUID().slice(0, 8)}`,
		second = `contacts-${randomUUID().slice(0, 8)}`
	const a = runWithUserContext(first, () => getPhoneContactStore())
	published(device, a)
	const b = runWithUserContext(second, () => getPhoneContactStore())
	expect(b).not.toBe(a)
	expect(b.contact(device, id)).toBeNull()
	expect(runWithUserContext(second, () => getPhoneContactStore(first))).toBe(a)
	expect(a.contact(device, id)?.display_name).toBe("Alex")
})
