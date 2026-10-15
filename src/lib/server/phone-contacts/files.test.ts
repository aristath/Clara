import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { beforeEach, afterEach, it, expect, vi } from "vitest"
import * as records from "../files/records"
import {
	bookPath,
	devicePath,
	recordPath,
	closeContactFiles,
	ContactFiles,
	PendingContactSave,
	ContactStorageError,
	persistContacts,
} from "./files"
import {
	createPhoneContactStore,
	configurePhoneContacts,
	beginPhoneContactScan,
	upsertPhoneContactBatch,
	finishPhoneContactScan,
	listPhoneContacts,
	applyPhoneContactChanges,
} from "./store"
let root: string
const device = "phone-device-key-a-1234",
	other = "phone-device-key-b-1234",
	scan = "11111111-1111-4111-8111-111111111111",
	next = "22222222-2222-4222-8222-222222222222",
	id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const contact = (name: string) => ({
	id,
	schemaVersion: 1,
	providerFingerprint: "a".repeat(64),
	displayName: name,
	phones: [{ number: "123456789" }],
	notes: "private note",
	sourceUpdatedAt: 1000,
	observedAt: 1100,
})
function published() {
	const store = createPhoneContactStore(root)
	configurePhoneContacts({ enabled: true, mode: "all", fields: ["phone_numbers", "notes"] }, device, 1000, store)
	beginPhoneContactScan({ scanId: scan }, device, 1100, store)
	upsertPhoneContactBatch({ scanId: scan, batchIndex: 0, contacts: [contact("Old")] }, device, 1200, store)
	finishPhoneContactScan({ scanId: scan, batchCount: 1, contactCount: 1 }, device, 1300, store)
	return store
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-contact-files-"))
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
	closeContactFiles()
	rmSync(root, { recursive: true, force: true })
})
it("keeps the old published book readable through a failed switch and recovers publication on restart", () => {
	const store = published()
	beginPhoneContactScan({ scanId: next }, device, 1400, store)
	upsertPhoneContactBatch({ scanId: next, batchIndex: 0, contacts: [contact("New")] }, device, 1500, store)
	const write = records.writeCopies
	let fail = true
	vi.spyOn(records, "writeCopies").mockImplementation((path, copy) => {
		if (fail && path.endsWith(devicePath(device) + "/head.json")) throw new Error("disk unavailable")
		write(path, copy)
	})
	expect(() => finishPhoneContactScan({ scanId: next, batchCount: 1, contactCount: 1 }, device, 1600, store)).toThrow(
		PendingContactSave,
	)
	expect(listPhoneContacts(device, store).map((row) => row.display_name)).toEqual(["Old"])
	configurePhoneContacts({ enabled: true, mode: "all", fields: [] }, other, 1700, store)
	expect(store.preferences(other)?.enabled).toBe(1)
	fail = false
	closeContactFiles(root)
	const reopened = createPhoneContactStore(root)
	expect(listPhoneContacts(device, reopened).map((row) => [row.display_name, row.published_at])).toEqual([
		["New", 1600],
	])
	expect(reopened.scan(device, next)?.status).toBe("complete")
})
it("repairs a damaged payload from the valid copy and retains damaged bytes until privacy deletion", () => {
	const store = published(),
		path = join(root, recordPath(`${bookPath(device, `scan:${scan}`)}/contacts`, id), "body.json")
	writeFileSync(path, "broken payload")
	expect(store.contact(device, id)?.payload_json).toContain("private note")
	expect(
		readdirSync(join(root, recordPath(`${bookPath(device, `scan:${scan}`)}/contacts`, id))).some((name) =>
			name.endsWith(".damaged"),
		),
	).toBe(true)
	applyPhoneContactChanges(
		{ upserts: [], removals: [{ id, expectedProviderFingerprint: "a".repeat(64) }] },
		device,
		1400,
		store,
	)
	expect(readFileSync(path, "utf8")).not.toContain("private note")
	expect(
		readdirSync(join(root, recordPath(`${bookPath(device, `scan:${scan}`)}/contacts`, id))).some((name) =>
			name.endsWith(".damaged"),
		),
	).toBe(false)
})
it("never interprets a missing book inventory as an empty complete snapshot", () => {
	const store = published(),
		prefix = bookPath(device, `scan:${scan}`)
	rmSync(join(root, prefix, "inventory.json"))
	rmSync(join(root, prefix, "inventory.json.bak"))
	expect(() => listPhoneContacts(device, store)).toThrow(ContactStorageError)
	expect(() => configurePhoneContacts({ enabled: true, mode: "all", fields: [] }, device, 1400, store)).toThrow(
		ContactStorageError,
	)
})
it("removes revoked fields and does not restore them after disable/re-enable", () => {
	const store = published()
	const path = join(root, recordPath(`${bookPath(device, `scan:${scan}`)}/contacts`, id), "body.json")
	writeFileSync(path, "damaged private note")
	store.contact(device, id)
	configurePhoneContacts({ enabled: true, mode: "all", fields: ["phone_numbers"] }, device, 1400, store)
	expect(store.contact(device, id)?.payload_json).not.toContain("private note")
	expect(readdirSync(join(path, "..")).some((name) => name.endsWith(".damaged"))).toBe(false)
	configurePhoneContacts({ enabled: false, mode: "all", fields: [] }, device, 1500, store)
	expect(listPhoneContacts(device, store)).toHaveLength(1)
	configurePhoneContacts({ enabled: true, mode: "all", fields: ["phone_numbers", "notes"] }, device, 1600, store)
	expect(store.contact(device, id)?.payload_json).not.toContain("private note")
})

it("retries a pending save without rerunning the accepted operation or losing its result", async () => {
	vi.useFakeTimers()
	const store = published(),
		write = records.writeCopies
	let unavailable = true,
		calls = 0
	vi.spyOn(records, "writeCopies").mockImplementation((path, copy) => {
		if (unavailable && path.endsWith("/preferences.json")) throw new Error("temporary disk failure")
		write(path, copy)
	})
	const saved = persistContacts(() => {
		calls++
		return configurePhoneContacts({ enabled: false, mode: "all", fields: [] }, device, 1400, store)
	})
	unavailable = false
	await vi.advanceTimersByTimeAsync(3000)
	expect(await saved).toMatchObject({ enabled: false, updated_at: 1400 })
	expect(calls).toBe(1)
})
it("indexes search metadata without opening contact bodies and rejects a second writer", () => {
	const store = published(),
		read = vi.spyOn(records, "readCopies")
	expect(store.metadata(device)[0]._match).toMatchObject({ phones: [{ number: "123456789" }] })
	expect(read.mock.calls.filter(([path]) => path.endsWith("/body.json"))).toEqual([])
	const otherWriter = new ContactFiles(root)
	expect(() => otherWriter.ensure()).toThrow("live writer")
	otherWriter.close()
})

it("uses metadata for a substantial address book without opening large photo payloads", () => {
	const store = createPhoneContactStore(root),
		bytes = Buffer.alloc(128 * 1024, 112),
		photo = {
			mimeType: "image/png",
			sha256: records.digest(bytes.toString()),
			dataBase64: bytes.toString("base64"),
		}
	configurePhoneContacts({ enabled: true, mode: "all", fields: ["phone_numbers", "photos"] }, device, 1000, store)
	beginPhoneContactScan({ scanId: scan }, device, 1100, store)
	for (let batch = 0; batch < 50; batch++) {
		const contacts = Array.from({ length: 10 }, (_, offset) => {
			const index = batch * 10 + offset
			return {
				id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
				schemaVersion: 1,
				providerFingerprint: "a".repeat(64),
				displayName: `Contact ${index}`,
				phones: [{ number: `123456${index}` }],
				sourceUpdatedAt: 1000,
				observedAt: 1100,
				...(index < 2 ? { photo } : {}),
			}
		})
		upsertPhoneContactBatch({ scanId: scan, batchIndex: batch, contacts }, device, 1200 + batch, store)
	}
	finishPhoneContactScan({ scanId: scan, batchCount: 50, contactCount: 500 }, device, 1400, store)
	const read = vi.spyOn(records, "readCopies")
	expect(store.metadata(device)).toHaveLength(500)
	expect(read.mock.calls.filter(([path]) => path.endsWith("/body.json"))).toHaveLength(0)
	expect(store.contact(device, "aaaaaaaa-aaaa-4aaa-8aaa-000000000499")?.display_name).toBe("Contact 499")
	expect(read.mock.calls.filter(([path]) => path.endsWith("/body.json"))).toHaveLength(1)
}, 15000)

it("does not publish a scan with a lost payload or accept a lost contact as an empty book", () => {
	const store = published()
	beginPhoneContactScan({ scanId: next }, device, 1400, store)
	upsertPhoneContactBatch({ scanId: next, batchIndex: 0, contacts: [contact("New")] }, device, 1500, store)
	const body = join(root, recordPath(`${bookPath(device, `scan:${next}`)}/contacts`, id), "body.json")
	rmSync(body)
	rmSync(body + ".bak")
	expect(() => finishPhoneContactScan({ scanId: next, batchCount: 1, contactCount: 1 }, device, 1600, store)).toThrow(
		ContactStorageError,
	)
	expect(listPhoneContacts(device, store)[0].display_name).toBe("Old")
	const oldRecord = join(root, recordPath(`${bookPath(device, `scan:${scan}`)}/contacts`, id))
	rmSync(oldRecord, { recursive: true })
	closeContactFiles(root)
	expect(() => listPhoneContacts(device, createPhoneContactStore(root))).toThrow("inventory is incomplete")
})
