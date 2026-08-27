import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createHash } from "node:crypto"
import { createSessionsDb } from "$lib/server/core/user-db"
import {
	beginPhoneContactScan,
	configurePhoneContacts,
	finishPhoneContactScan,
	listPhoneContacts,
	purgePhoneContactsForDevice,
	upsertPhoneContactBatch,
} from "./store"

const PHONE_A = "phone-device-key-a-1234"
const PHONE_B = "phone-device-key-b-1234"
const SCAN_A = "11111111-1111-4111-8111-111111111111"
const SCAN_B = "22222222-2222-4222-8222-222222222222"

function contact(id: string, name: string, phone: string): Record<string, unknown> {
	return {
		id,
		schemaVersion: 1,
		displayName: name,
		phones: [{ number: phone, normalizedNumber: phone.replace(/\D/g, ""), label: "Mobile", isPrimary: true }],
		sourceUpdatedAt: 1_000,
		observedAt: 2_000,
	}
}

describe("phone contact snapshots", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createSessionsDb(":memory:").db
		configurePhoneContacts({ enabled: true, mode: "all", fields: ["phone_numbers"] }, PHONE_A, 900, db)
	})

	afterEach(() => db.close())

	it("publishes a complete multi-batch snapshot atomically", () => {
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		upsertPhoneContactBatch(
			{
				scanId: SCAN_A,
				batchIndex: 0,
				contacts: [contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111")],
			},
			PHONE_A,
			1_100,
			db,
		)
		expect(listPhoneContacts(PHONE_A, db)).toEqual([])
		upsertPhoneContactBatch(
			{
				scanId: SCAN_A,
				batchIndex: 1,
				contacts: [contact("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Bea", "+30 222")],
			},
			PHONE_A,
			1_200,
			db,
		)
		expect(finishPhoneContactScan({ scanId: SCAN_A, batchCount: 2, contactCount: 2 }, PHONE_A, 1_300, db)).toEqual({
			published: 2,
			removed: 0,
		})
		expect(listPhoneContacts(PHONE_A, db).map((row) => row.display_name)).toEqual(["Alex", "Bea"])

		beginPhoneContactScan({ scanId: SCAN_B }, PHONE_A, 2_000, db)
		upsertPhoneContactBatch(
			{
				scanId: SCAN_B,
				batchIndex: 0,
				contacts: [contact("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Beatrice", "+30 222")],
			},
			PHONE_A,
			2_100,
			db,
		)
		expect(listPhoneContacts(PHONE_A, db).map((row) => row.display_name)).toEqual(["Alex", "Bea"])
		expect(finishPhoneContactScan({ scanId: SCAN_B, batchCount: 1, contactCount: 1 }, PHONE_A, 2_200, db)).toEqual({
			published: 1,
			removed: 1,
		})
		expect(listPhoneContacts(PHONE_A, db).map((row) => row.display_name)).toEqual(["Beatrice"])
	})

	it("deduplicates batch retries and rejects conflicting or incomplete scans", () => {
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		const payload = {
			scanId: SCAN_A,
			batchIndex: 0,
			contacts: [contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111")],
		}
		expect(upsertPhoneContactBatch(payload, PHONE_A, 1_100, db)).toEqual({ accepted: 1, duplicate: false })
		expect(upsertPhoneContactBatch(payload, PHONE_A, 1_200, db)).toEqual({ accepted: 1, duplicate: true })
		expect(() =>
			upsertPhoneContactBatch(
				{ ...payload, contacts: [contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Changed", "+30 111")] },
				PHONE_A,
				1_300,
				db,
			),
		).toThrow("contact_batch_conflict")
		expect(() =>
			finishPhoneContactScan({ scanId: SCAN_A, batchCount: 2, contactCount: 1 }, PHONE_A, 1_400, db),
		).toThrow("contact_scan_incomplete")
	})

	it("enforces the configured field scope including verified photo bytes", () => {
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		expect(() =>
			upsertPhoneContactBatch(
				{
					scanId: SCAN_A,
					batchIndex: 0,
					contacts: [
						{
							...contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111"),
							emails: [{ address: "alex@example.com" }],
						},
					],
				},
				PHONE_A,
				1_100,
				db,
			),
		).toThrow("contact_field_not_approved")

		const bytes = Buffer.from("thumbnail")
		configurePhoneContacts({ enabled: true, mode: "selected", fields: ["photos"] }, PHONE_B, 1_200, db)
		beginPhoneContactScan({ scanId: SCAN_B }, PHONE_B, 1_300, db)
		expect(() =>
			upsertPhoneContactBatch(
				{
					scanId: SCAN_B,
					batchIndex: 0,
					contacts: [
						{
							id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
							schemaVersion: 1,
							displayName: "Bea",
							photo: {
								mimeType: "image/jpeg",
								sha256: createHash("sha256").update(bytes).digest("hex").replace(/^./, "0"),
								dataBase64: bytes.toString("base64"),
							},
							sourceUpdatedAt: 1_000,
							observedAt: 2_000,
						},
					],
				},
				PHONE_B,
				1_400,
				db,
			),
		).toThrow("contact_photo_digest_invalid")
	})

	it("accepts Android's standard yearless birthday representation", () => {
		configurePhoneContacts({ enabled: true, mode: "selected", fields: ["birthdays"] }, PHONE_A, 950, db)
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		expect(
			upsertPhoneContactBatch(
				{
					scanId: SCAN_A,
					batchIndex: 0,
					contacts: [
						{
							id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
							schemaVersion: 1,
							displayName: "Alex",
							birthdays: [{ date: "--02-03" }, { date: "1980-02-03" }],
							sourceUpdatedAt: 1_000,
							observedAt: 2_000,
						},
					],
				},
				PHONE_A,
				1_100,
				db,
			),
		).toEqual({ accepted: 1, duplicate: false })
	})

	it("abandons an in-flight snapshot when consent scopes change", () => {
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		upsertPhoneContactBatch(
			{
				scanId: SCAN_A,
				batchIndex: 0,
				contacts: [contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111")],
			},
			PHONE_A,
			1_100,
			db,
		)
		configurePhoneContacts({ enabled: true, mode: "all", fields: ["email_addresses"] }, PHONE_A, 1_200, db)
		expect(() =>
			finishPhoneContactScan({ scanId: SCAN_A, batchCount: 1, contactCount: 1 }, PHONE_A, 1_300, db),
		).toThrow("contact_scan_not_active")
		expect(
			db.prepare(`SELECT COUNT(*) FROM phone_contact_stage WHERE device_pubkey = ?`).pluck().get(PHONE_A),
		).toBe(0)
	})

	it("isolates devices and separates disabling from explicit deletion", () => {
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		upsertPhoneContactBatch(
			{
				scanId: SCAN_A,
				batchIndex: 0,
				contacts: [contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111")],
			},
			PHONE_A,
			1_100,
			db,
		)
		finishPhoneContactScan({ scanId: SCAN_A, batchCount: 1, contactCount: 1 }, PHONE_A, 1_200, db)
		configurePhoneContacts({ enabled: false, mode: "all", fields: [] }, PHONE_A, 1_300, db)
		expect(listPhoneContacts(PHONE_A, db)).toHaveLength(1)
		expect(listPhoneContacts(PHONE_B, db)).toEqual([])
		expect(purgePhoneContactsForDevice(PHONE_A, db)).toEqual({ contacts: 1, preferences: 1 })
		expect(listPhoneContacts(PHONE_A, db)).toEqual([])
	})
})
