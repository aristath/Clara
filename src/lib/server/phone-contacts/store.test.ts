import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createHash } from "node:crypto"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	applyPhoneContactChanges,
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
const FINGERPRINT_A = "a".repeat(64)
const FINGERPRINT_B = "b".repeat(64)

function contact(id: string, name: string, phone: string): Record<string, unknown> {
	return {
		id,
		schemaVersion: 1,
		providerFingerprint: FINGERPRINT_A,
		displayName: name,
		phones: [{ number: phone, normalizedNumber: phone.replace(/\D/g, ""), label: "Mobile", isPrimary: true }],
		sourceUpdatedAt: 1_000,
		observedAt: 2_000,
	}
}

describe("phone contact snapshots", () => {
	let db: DatabaseType

	beforeEach(() => {
		db = createUserStateDb(":memory:").db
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

	it("preserves person links for contacts retained by a full snapshot", () => {
		const contactId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
		const recordKey = `${PHONE_A}:${contactId}`
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		upsertPhoneContactBatch(
			{ scanId: SCAN_A, batchIndex: 0, contacts: [contact(contactId, "Alex", "+30 111")] },
			PHONE_A,
			1_100,
			db,
		)
		finishPhoneContactScan({ scanId: SCAN_A, batchCount: 1, contactCount: 1 }, PHONE_A, 1_200, db)
		db.prepare(
			`INSERT INTO phone_people(id, display_name, relationship, aliases_json, notes, created_at, updated_at)
			 VALUES (?, ?, NULL, '[]', NULL, ?, ?)`,
		).run("person-alex", "Alex", 1_200, 1_200)
		db.prepare(
			`INSERT INTO phone_contact_person_links(record_key, person_id, linked_by, linked_at)
			 VALUES (?, ?, 'test', ?)`,
		).run(recordKey, "person-alex", 1_200)

		beginPhoneContactScan({ scanId: SCAN_B }, PHONE_A, 1_300, db)
		upsertPhoneContactBatch(
			{ scanId: SCAN_B, batchIndex: 0, contacts: [contact(contactId, "Alex Updated", "+30 111")] },
			PHONE_A,
			1_400,
			db,
		)
		finishPhoneContactScan({ scanId: SCAN_B, batchCount: 1, contactCount: 1 }, PHONE_A, 1_500, db)

		expect(
			db.prepare(`SELECT person_id FROM phone_contact_person_links WHERE record_key = ?`).pluck().get(recordKey),
		).toBe("person-alex")
	})

	it("stores long notes without truncating them", () => {
		const note = `  ${"n".repeat(8_000)}\n`
		configurePhoneContacts({ enabled: true, mode: "all", fields: ["phone_numbers", "notes"] }, PHONE_A, 950, db)
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)
		upsertPhoneContactBatch(
			{
				scanId: SCAN_A,
				batchIndex: 0,
				contacts: [{ ...contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111"), notes: note }],
			},
			PHONE_A,
			1_100,
			db,
		)
		finishPhoneContactScan({ scanId: SCAN_A, batchCount: 1, contactCount: 1 }, PHONE_A, 1_200, db)

		const stored = JSON.parse(listPhoneContacts(PHONE_A, db)[0].payload_json) as { notes: string }
		expect(stored.notes).toBe(note)
	})

	it("accepts provider-owned contact values without form-style rejection", () => {
		configurePhoneContacts(
			{ enabled: true, mode: "all", fields: ["phone_numbers", "email_addresses"] },
			PHONE_A,
			950,
			db,
		)
		const providerContact = {
			...contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111"),
			phones: Array.from({ length: 60 }, (_, index) => ({ number: `extension ${index}` })),
			emails: [{ address: "legacy local address" }],
		}
		beginPhoneContactScan({ scanId: SCAN_A }, PHONE_A, 1_000, db)

		expect(() =>
			upsertPhoneContactBatch({ scanId: SCAN_A, batchIndex: 0, contacts: [providerContact] }, PHONE_A, 1_100, db),
		).not.toThrow()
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
							providerFingerprint: FINGERPRINT_B,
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
							providerFingerprint: FINGERPRINT_A,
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

	it("applies incremental changes only against the exact server revision", () => {
		const alex = contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex", "+30 111")
		expect(
			applyPhoneContactChanges(
				{ upserts: [{ contact: alex, expectedProviderFingerprint: null }], removals: [] },
				PHONE_A,
				1_000,
				db,
			),
		).toEqual({
			upserted: 1,
			removed: 0,
		})
		expect(listPhoneContacts(PHONE_A, db).map((row) => row.display_name)).toEqual(["Alex"])

		const updated = {
			...alex,
			displayName: "Alexandra",
			providerFingerprint: FINGERPRINT_B,
			sourceUpdatedAt: 1_100,
			observedAt: 1_200,
		}
		expect(() =>
			applyPhoneContactChanges(
				{ upserts: [{ contact: updated, expectedProviderFingerprint: FINGERPRINT_B }], removals: [] },
				PHONE_A,
				1_300,
				db,
			),
		).toThrow("contact_change_conflict")
		expect(listPhoneContacts(PHONE_A, db).map((row) => row.display_name)).toEqual(["Alex"])
		expect(
			applyPhoneContactChanges(
				{ upserts: [{ contact: updated, expectedProviderFingerprint: FINGERPRINT_A }], removals: [] },
				PHONE_A,
				1_300,
				db,
			),
		).toEqual({
			upserted: 1,
			removed: 0,
		})
		expect(listPhoneContacts(PHONE_A, db).map((row) => row.display_name)).toEqual(["Alexandra"])
		expect(() =>
			applyPhoneContactChanges(
				{
					upserts: [],
					removals: [
						{
							id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
							expectedProviderFingerprint: FINGERPRINT_A,
						},
					],
				},
				PHONE_A,
				1_400,
				db,
			),
		).toThrow("contact_change_conflict")
		expect(listPhoneContacts(PHONE_A, db)).toHaveLength(1)
		expect(
			applyPhoneContactChanges(
				{
					upserts: [],
					removals: [
						{
							id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
							expectedProviderFingerprint: FINGERPRINT_B,
						},
					],
				},
				PHONE_A,
				1_500,
				db,
			),
		).toEqual({ upserted: 0, removed: 1 })
		expect(listPhoneContacts(PHONE_A, db)).toEqual([])
	})
})
