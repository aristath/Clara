import Database from "better-sqlite3"
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { beforeEach, afterEach, it, expect } from "vitest"
import { ensureLegacyPhoneContacts } from "./legacy-fixture"
import { readContactMigrationSource, migratePhoneContacts, contactMigrationPlan } from "./migrate"
import { createPhoneContactStore } from "./store"
import { closeContactFiles } from "./files"
let root: string, dir: string, db: InstanceType<typeof Database>
const device = "phone-device-key-a-1234",
	id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	scan = "11111111-1111-4111-8111-111111111111"
const payload = JSON.stringify({
	id,
	schemaVersion: 1,
	providerFingerprint: "a".repeat(64),
	displayName: "Αλέξης",
	phones: [{ number: "123456789" }],
	notes: "  Preserve exact whitespace\n",
	sourceUpdatedAt: 1000,
	observedAt: 1100,
})
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-contact-migration-test-"))
	dir = join(root, "users", "retained")
	mkdirSync(dir, { recursive: true })
	db = new Database(join(dir, ".state.sqlite"))
	db.pragma("journal_mode=WAL")
	ensureLegacyPhoneContacts(db)
	db.prepare("INSERT INTO phone_contact_preferences VALUES(?,1,'all',?,1000,1200)").run(
		device,
		'["phone_numbers","notes"]',
	)
	db.prepare("INSERT INTO phone_contacts VALUES(?,?,?,?,?,?,1000,1100,1200)").run(
		`${device}:${id}`,
		id,
		device,
		"Αλέξης",
		"exact searchable\ntext",
		payload,
	)
	db.prepare("INSERT INTO phone_contact_scans VALUES(?,?,'active',1300,NULL)").run(device, scan)
	db.prepare("INSERT INTO phone_contact_stage VALUES(?,?,?,?,?,?,1000,1400)").run(
		device,
		scan,
		id,
		"Staged",
		"stage search",
		payload,
	)
	db.prepare("INSERT INTO phone_contact_scan_batches VALUES(?,?,0,'original-digest',1,1400)").run(device, scan)
	db.prepare("INSERT INTO phone_people VALUES('person','Alex','friend','[\"Al\"]','person note',900,1000)").run()
	db.prepare("INSERT INTO phone_contact_person_links VALUES(?,'person','user:retained',1200)").run(`${device}:${id}`)
})
afterEach(() => {
	db.close()
	closeContactFiles()
	rmSync(root, { recursive: true, force: true })
})
it("preserves all seven tables exactly from a live WAL snapshot without changing original bytes", () => {
	const before = readFileSync(join(dir, ".state.sqlite")),
		wal = readFileSync(join(dir, ".state.sqlite-wal")),
		source = readContactMigrationSource(dir)
	expect(migratePhoneContacts(root, { dryRun: true }).users[0].counts).toEqual(
		Object.fromEntries(Object.keys(source.rows).map((name) => [name, 1])),
	)
	expect(existsSync(join(dir, "phone-contacts"))).toBe(false)
	migratePhoneContacts(root)
	migratePhoneContacts(root, { verify: true })
	migratePhoneContacts(root)
	expect(readFileSync(join(dir, ".state.sqlite"))).toEqual(before)
	expect(readFileSync(join(dir, ".state.sqlite-wal"))).toEqual(wal)
	const store = createPhoneContactStore(join(dir, "phone-contacts"))
	expect(store.contact(device, id)).toMatchObject({
		payload_json: payload,
		published_at: 1200,
		searchable_text: "exact searchable\ntext",
	})
	expect(store.scan(device, scan)).toEqual(source.rows.phone_contact_scans[0])
	expect(store.batches(device, scan)).toEqual(source.rows.phone_contact_scan_batches)
	expect(store.bookContact(device, `scan:${scan}`, id)?.payload_json).toBe(payload)
	expect(store.person("person")).toEqual(source.rows.phone_people[0])
	expect(store.link(`${device}:${id}`)).toEqual(source.rows.phone_contact_person_links[0])
})
it("resumes matching partial publication but never overwrites newer file state", () => {
	const planned = contactMigrationPlan(dir)
	migratePhoneContacts(root)
	const path = [...planned.files.keys()].find((path) => path.endsWith("/body.json"))!
	rmSync(join(dir, "phone-contacts", path + ".bak"))
	rmSync(join(dir, "phone-contacts", "initialized"))
	migratePhoneContacts(root)
	migratePhoneContacts(root, { verify: true })
	const store = createPhoneContactStore(join(dir, "phone-contacts"))
	store.atomic(() => store.savePerson({ ...store.person("person")!, notes: "Newer" }))
	closeContactFiles()
	expect(() => migratePhoneContacts(root)).toThrow("Conflicting/newer")
	expect(createPhoneContactStore(join(dir, "phone-contacts")).person("person")?.notes).toBe("Newer")
})
it("preflights all destinations before publishing any user and reports orphan links", () => {
	const other = join(root, "users", "z-conflict", "phone-contacts")
	mkdirSync(other, { recursive: true })
	writeFileSync(join(other, "unexpected.json"), "preserve")
	expect(() => migratePhoneContacts(root)).toThrow("Conflicting/newer")
	expect(existsSync(join(dir, "phone-contacts"))).toBe(false)
	rmSync(join(root, "users", "z-conflict"), { recursive: true })
	db.pragma("foreign_keys=OFF")
	db.prepare("UPDATE phone_contact_person_links SET person_id='missing'").run()
	expect(() => migratePhoneContacts(root)).toThrow("Orphan contact/person link")
	expect(existsSync(join(dir, "phone-contacts"))).toBe(false)
})
it("rejects unexpectedly missing sources instead of publishing an empty book", () => {
	const missing = join(root, "users", "missing")
	mkdirSync(missing)
	writeFileSync(join(missing, ".state.sqlite-wal"), "backup")
	expect(() => migratePhoneContacts(root)).toThrow("verify source availability")
})

it("preserves a damaged destination for repair instead of replacing it during migration", () => {
	migratePhoneContacts(root)
	const path = [...contactMigrationPlan(dir).files.keys()].find((path) => path.endsWith("/body.json"))!
	const target = join(dir, "phone-contacts", path)
	writeFileSync(target, "damaged destination")
	expect(() => migratePhoneContacts(root)).toThrow()
	expect(readFileSync(target, "utf8")).toBe("damaged destination")
	expect(existsSync(target + ".bak")).toBe(true)
})

it("does not publish malformed source payloads or incomplete source schemas", () => {
	db.prepare("UPDATE phone_contacts SET payload_json='broken'").run()
	const wal = readFileSync(join(dir, ".state.sqlite-wal"))
	expect(() => migratePhoneContacts(root)).toThrow()
	expect(readFileSync(join(dir, ".state.sqlite-wal"))).toEqual(wal)
	expect(existsSync(join(dir, "phone-contacts"))).toBe(false)
	db.exec("DROP TABLE phone_contact_person_links")
	expect(() => migratePhoneContacts(root)).toThrow("Incomplete contact source schema")
})
