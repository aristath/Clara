import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, it, expect, vi } from "vitest"
import { getPhoneContactStore } from "./store"
import { closeContactFiles } from "./files"
import { getUserStateHandle } from "../core/user-db"
import { runWithUserContext } from "../core/users"
import * as receipts from "../sync/write-keys"
import { dispatchPipeWrite } from "../edge/bridge"
let user: string
const device = "phone-device-key-a-1234",
	scan = "11111111-1111-4111-8111-111111111111",
	id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const contact = {
	id,
	schemaVersion: 1,
	providerFingerprint: "a".repeat(64),
	displayName: "Alex",
	phones: [{ number: "123456789" }],
	sourceUpdatedAt: 1000,
	observedAt: 1100,
}
const write = (op: Parameters<typeof dispatchPipeWrite>[1], payload: Record<string, unknown>, key: string) =>
	dispatchPipeWrite(user, op, payload, key, device)
beforeEach(() => {
	user = `contacts-pipe-${randomUUID().slice(0, 8)}`
	getUserStateHandle(user)
})
afterEach(() => {
	vi.restoreAllMocks()
	getUserStateHandle(user).db.close()
	closeContactFiles()
})
async function staged() {
	await write(
		"phone.contact.configure",
		{ enabled: true, mode: "all", fields: ["phone_numbers"] },
		"contact-config-0001",
	)
	await write("phone.contact.scan.begin", { scanId: scan }, "contact-begin-0001")
	await write("phone.contact.batch", { scanId: scan, batchIndex: 0, contacts: [contact] }, "contact-batch-0001")
}
it("repairs a failed SQL receipt from the original file acknowledgement without publishing twice", async () => {
	await staged()
	vi.spyOn(receipts, "recordWriteAck").mockImplementationOnce(() => {
		throw new Error("SQL receipt unavailable")
	})
	await expect(
		write("phone.contact.scan.finish", { scanId: scan, batchCount: 1, contactCount: 1 }, "contact-finish-0001"),
	).rejects.toThrow("SQL receipt unavailable")
	expect(await write("phone.contact.scan.finish", { ignored: "replay payload" }, "contact-finish-0001")).toEqual({
		ok: true,
		ref: { published: 1, removed: 0 },
	})
	const store = getPhoneContactStore(user)
	expect(store.metadata(device)).toHaveLength(1)
	expect(store.scan(device, scan)?.status).toBe("complete")
	expect(
		getUserStateHandle(user)
			.db.prepare(
				"SELECT name FROM sqlite_master WHERE name IN ('phone_contacts','phone_people','phone_contact_preferences')",
			)
			.all(),
	).toEqual([])
})
it("returns the same acknowledgement for concurrent duplicate finish calls", async () => {
	await staged()
	const results = await Promise.all(
		Array.from({ length: 3 }, () =>
			write(
				"phone.contact.scan.finish",
				{ scanId: scan, batchCount: 1, contactCount: 1 },
				"contact-finish-concurrent",
			),
		),
	)
	expect(results).toEqual(Array.from({ length: 3 }, () => ({ ok: true, ref: { published: 1, removed: 0 } })))
})
it("rejects an invalid delta atomically and keeps the previous published contacts", async () => {
	await staged()
	await write("phone.contact.scan.finish", { scanId: scan, batchCount: 1, contactCount: 1 }, "contact-finish-0001")
	expect(
		await write(
			"phone.contact.changes",
			{
				upserts: [
					{ contact: { ...contact, displayName: "Changed" }, expectedProviderFingerprint: "a".repeat(64) },
				],
				removals: [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", expectedProviderFingerprint: "a".repeat(64) }],
			},
			"contact-change-invalid",
		),
	).toMatchObject({ ok: false, error: "contact_change_conflict" })
	expect(runWithUserContext(user, () => getPhoneContactStore().contact(device, id)?.display_name)).toBe("Alex")
	expect(await write("phone.contact.changes", { upserts: [], removals: [] }, "contact-change-invalid")).toMatchObject(
		{ ok: false, error: "contact_change_conflict" },
	)
})
