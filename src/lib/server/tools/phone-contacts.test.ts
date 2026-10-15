import { testContactStoreForDatabase } from "$lib/server/phone-contacts/test-support"
import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { AppHandle } from "$lib/server/core/app-store"
import { createAppStore } from "$lib/server/core/app-store"
import { createUserStateDb } from "$lib/server/core/user-db"
import {
	beginPhoneContactScan,
	configurePhoneContacts,
	finishPhoneContactScan,
	upsertPhoneContactBatch,
} from "$lib/server/phone-contacts/store"
import {
	linkPhonePerson,
	potentialPhoneContactDuplicates,
	queuePhoneContactCreate,
	queuePhoneContactDelete,
	queuePhoneContactEdit,
	resolvePhoneContact,
	searchPhoneContacts,
} from "./phone-contacts"
import { pendingPhoneDeviceCommands } from "$lib/server/phone-device/commands"

const PHONE_A = "phone-a-public-key"
const PHONE_B = "phone-b-public-key"
const PROVIDER_FINGERPRINT = "a".repeat(64)

function contact(id: string, displayName: string, phone: string, email?: string): Record<string, unknown> {
	return {
		id,
		schemaVersion: 1,
		providerFingerprint: PROVIDER_FINGERPRINT,
		displayName,
		name: { given: displayName.split(" ")[0], family: displayName.split(" ").slice(1).join(" ") },
		phones: [{ number: phone, normalizedNumber: phone.replace(/\D/g, ""), isPrimary: true }],
		...(email ? { emails: [{ address: email, isPrimary: true }] } : {}),
		sourceUpdatedAt: 1_000,
		observedAt: 2_000,
	}
}

describe("phone contact knowledge tools", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createUserStateDb>
	let phoneAId: number
	let phoneBId: number

	beforeEach(() => {
		app = createAppStore(testAppRoot())
		userDb = createUserStateDb(":memory:")
		phoneAId = app.registerDevice(PHONE_A, "Nothing Phone", "user-1")!
		phoneBId = app.registerDevice(PHONE_B, "Tablet", "user-1")!
		for (const [device, scanId, contacts] of [
			[
				PHONE_A,
				"11111111-1111-4111-8111-111111111111",
				[
					contact("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Alex Example", "+30 111", "alex@example.com"),
					contact("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Alex Other", "+30 222"),
				],
			],
			[
				PHONE_B,
				"22222222-2222-4222-8222-222222222222",
				[contact("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "Alexandra Example", "+30 111")],
			],
		] as const) {
			configurePhoneContacts(
				{
					enabled: true,
					mode: "all",
					fields: ["names", "phone_numbers", "email_addresses", "birthdays", "notes"],
				},
				device,
				900,
				testContactStoreForDatabase(userDb.db),
			)
			beginPhoneContactScan({ scanId }, device, 1_000, testContactStoreForDatabase(userDb.db))
			upsertPhoneContactBatch(
				{ scanId, batchIndex: 0, contacts },
				device,
				1_100,
				testContactStoreForDatabase(userDb.db),
			)
			finishPhoneContactScan(
				{ scanId, batchCount: 1, contactCount: contacts.length },
				device,
				1_200,
				testContactStoreForDatabase(userDb.db),
			)
		}
	})

	afterEach(() => {
		app.close()
		userDb.db.close()
	})

	it("searches approved fields across the user's live devices without exposing device keys", () => {
		const result = searchPhoneContacts(
			{ query: "alex", limit: 10 },
			"user-1",
			app,
			testContactStoreForDatabase(userDb.db),
		)
		expect(result.untrusted_external_data).toBe(true)
		expect(result.contacts).toHaveLength(3)
		expect(result.contacts.map((row) => row.device_label)).toEqual(["Nothing Phone", "Nothing Phone", "Tablet"])
		expect(result.contacts.every((row) => !("device_pubkey" in row))).toBe(true)
		expect(result.contacts.every((row) => JSON.stringify(row).includes("dataBase64") === false)).toBe(true)
		expect(
			result.contacts.every(
				(row) =>
					row.content_boundary === "untrusted_external_data" &&
					(row.provenance as Record<string, unknown>).untrusted === true,
			),
		).toBe(true)
	})

	it("resolves explicit relationship aliases but reports ambiguous names", () => {
		const linked = linkPhonePerson(
			{
				contact_refs: [{ device_id: phoneAId, contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
				display_name: "Alex Example",
				relationship: "mother",
				aliases: ["Mom", "Mum"],
			},
			"user-1",
			app,
			testContactStoreForDatabase(userDb.db),
		)
		expect(linked.person).toMatchObject({ relationship: "mother", aliases: ["Mom", "Mum"] })
		expect(
			resolvePhoneContact({ reference: "Mom" }, "user-1", app, testContactStoreForDatabase(userDb.db)),
		).toMatchObject({
			status: "found",
			contact: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
		})
		expect(
			resolvePhoneContact({ reference: "Alex" }, "user-1", app, testContactStoreForDatabase(userDb.db)),
		).toMatchObject({
			status: "ambiguous",
		})
	})

	it("proposes exact endpoint duplicates and removes them only after an explicit person link", () => {
		const proposals = potentialPhoneContactDuplicates({}, "user-1", app, testContactStoreForDatabase(userDb.db))
		expect(proposals).toHaveLength(1)
		expect(proposals[0]).toMatchObject({
			left: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
			right: { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
			reasons: ["phone:30111"],
		})
		const first = linkPhonePerson(
			{
				contact_refs: [{ device_id: phoneAId, contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
				display_name: "Alex Example",
			},
			"user-1",
			app,
			testContactStoreForDatabase(userDb.db),
		)
		linkPhonePerson(
			{
				person_id: first.person.id,
				contact_refs: [{ device_id: phoneBId, contact_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }],
			},
			"user-1",
			app,
			testContactStoreForDatabase(userDb.db),
		)
		expect(potentialPhoneContactDuplicates({}, "user-1", app, testContactStoreForDatabase(userDb.db))).toEqual([])
	})

	it("queues native contact creation and edits only for an owned explicit phone contact", () => {
		expect(() =>
			queuePhoneContactCreate(
				{ display_name: "Ada Lovelace" },
				"user-1",
				app,
				userDb.db,
				testContactStoreForDatabase(userDb.db),
			),
		).toThrow("phone_device_required")

		const create = queuePhoneContactCreate(
			{
				device_id: phoneAId,
				display_name: "Ada Lovelace",
				phones: [{ value: "+44 20 1234", label: "mobile" }],
				birthday: "--12-10",
			},
			"user-1",
			app,
			userDb.db,
			testContactStoreForDatabase(userDb.db),
		)
		const edit = queuePhoneContactEdit(
			{
				device_id: phoneAId,
				contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				emails: [{ value: "alex.new@example.com" }],
			},
			"user-1",
			app,
			userDb.db,
			testContactStoreForDatabase(userDb.db),
		)
		const remove = queuePhoneContactDelete(
			{ device_id: phoneAId, contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
			"user-1",
			app,
			userDb.db,
			testContactStoreForDatabase(userDb.db),
		)

		expect(create).toMatchObject({
			kind: "contact_create",
			status: "pending_execution",
			device_id: phoneAId,
			delivery: "automatic",
		})
		expect(edit).toMatchObject({
			kind: "contact_edit",
			status: "pending_execution",
			device_id: phoneAId,
			delivery: "automatic",
		})
		expect(remove).toMatchObject({
			kind: "contact_delete",
			status: "pending_execution",
			device_id: phoneAId,
			delivery: "automatic",
		})
		const pending = pendingPhoneDeviceCommands(PHONE_A, Date.now(), userDb.db)
		expect(pending).toHaveLength(3)
		expect(pending).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "contact_create", display_name: "Ada Lovelace" }),
				expect.objectContaining({
					kind: "contact_edit",
					contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					expected_provider_fingerprint: PROVIDER_FINGERPRINT,
					emails: [{ value: "alex.new@example.com" }],
				}),
				expect.objectContaining({
					kind: "contact_delete",
					contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					expected_provider_fingerprint: PROVIDER_FINGERPRINT,
				}),
			]),
		)
		expect(() =>
			queuePhoneContactEdit(
				{
					device_id: phoneBId,
					contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					display_name: "Wrong device",
				},
				"user-1",
				app,
				userDb.db,
				testContactStoreForDatabase(userDb.db),
			),
		).toThrow("phone_contact_not_found")
	})

	it("preserves scalar clears and rejects writes outside the synchronized field scope", () => {
		queuePhoneContactEdit(
			{
				device_id: phoneAId,
				contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				notes: null,
			},
			"user-1",
			app,
			userDb.db,
			testContactStoreForDatabase(userDb.db),
		)
		expect(pendingPhoneDeviceCommands(PHONE_A, Date.now(), userDb.db)).toEqual(
			expect.arrayContaining([expect.objectContaining({ kind: "contact_edit", notes: null })]),
		)

		configurePhoneContacts(
			{ enabled: true, mode: "all", fields: ["names"] },
			PHONE_A,
			Date.now(),
			testContactStoreForDatabase(userDb.db),
		)
		expect(() =>
			queuePhoneContactEdit(
				{
					device_id: phoneAId,
					contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					emails: [{ value: "hidden@example.com" }],
				},
				"user-1",
				app,
				userDb.db,
				testContactStoreForDatabase(userDb.db),
			),
		).toThrow("contact_field_not_synchronized")

		configurePhoneContacts(
			{ enabled: false, mode: "all", fields: ["names"] },
			PHONE_A,
			Date.now(),
			testContactStoreForDatabase(userDb.db),
		)
		expect(() =>
			queuePhoneContactDelete(
				{ device_id: phoneAId, contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
				"user-1",
				app,
				userDb.db,
				testContactStoreForDatabase(userDb.db),
			),
		).toThrow("contact_access_disabled")
	})

	it("never searches another user's or revoked device's contacts", () => {
		const otherId = app.registerDevice("other-user-phone-key", "Other", "other")!
		expect(() =>
			searchPhoneContacts(
				{ device_id: otherId, query: "Alex" },
				"user-1",
				app,
				testContactStoreForDatabase(userDb.db),
			),
		).toThrow("phone_device_not_found")
		app.revokeDevice(phoneBId)
		expect(
			searchPhoneContacts({ query: "Alex" }, "user-1", app, testContactStoreForDatabase(userDb.db)).contacts,
		).toHaveLength(2)
	})
})
