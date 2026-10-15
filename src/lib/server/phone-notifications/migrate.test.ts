import Database from "better-sqlite3"
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach, it, expect } from "vitest"
import { ensureLegacyPhoneNotifications } from "./legacy-fixture"
import { migratePhoneNotifications, readNotificationMigrationSource, notificationMigrationPlan } from "./migrate"
import { createPhoneNotificationStore } from "./persistence"
import { closeIncomingNotificationFiles } from "./files"
const device = "device-a-public-key",
	id = "8eb4de64-8725-4d4b-8855-0ea8f96c7921",
	command = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
let root: string, dir: string, db: InstanceType<typeof Database>
const payload = JSON.stringify({
	id,
	platformKey: "exact-original-platform-key",
	title: "  Exact words\n",
	observedAt: 1100,
	clearable: true,
})
const withoutRowid = ({ __rowid: _rowid, ...row }: Record<string, unknown>) => row
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-incoming-migration-test-"))
	dir = join(root, "users", "retained")
	mkdirSync(dir, { recursive: true })
	db = new Database(join(dir, ".state.sqlite"))
	db.pragma("journal_mode=WAL")
	ensureLegacyPhoneNotifications(db)
	db.prepare(
		"INSERT INTO phone_notifications VALUES(?,?,?,'org.example.chat','Chat','channel','msg',1,1000,1100,NULL,NULL,'exact search',?)",
	).run(`${device}:${id}`, id, device, payload)
	db.prepare("INSERT INTO phone_notification_preferences VALUES(?,3650,1000)").run(device)
	db.prepare(
		"INSERT INTO phone_notification_events(record_key,event_type,occurred_at,payload_json)VALUES(?,'posted',1100,?)",
	).run(`${device}:${id}`, payload)
	db.prepare("UPDATE sqlite_sequence SET seq=9000 WHERE name='phone_notification_events'").run()
	db.prepare(
		"INSERT INTO phone_notification_commands VALUES(?,?,?,?,'dismiss',NULL,NULL,NULL,'pending_confirmation','user:retained','always',NULL,1200,601200,NULL,NULL)",
	).run(command, `${device}:${id}`, device, id)
})
afterEach(() => {
	db.close()
	closeIncomingNotificationFiles()
	rmSync(root, { recursive: true, force: true })
})
it("preserves every source field and event allocation from private WAL copies without changing original bytes", () => {
	const names = [".state.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"],
		before = names.map((name) => readFileSync(join(dir, name))),
		source = readNotificationMigrationSource(dir)
	expect(migratePhoneNotifications(root, { dryRun: true }).users[0].counts).toEqual(
		Object.fromEntries(Object.keys(source.rows).map((name) => [name, 1])),
	)
	expect(existsSync(join(dir, "phone-notifications"))).toBe(false)
	migratePhoneNotifications(root)
	migratePhoneNotifications(root, { verify: true })
	migratePhoneNotifications(root)
	names.forEach((name, index) => expect(readFileSync(join(dir, name))).toEqual(before[index]))
	const store = createPhoneNotificationStore(join(dir, "phone-notifications"))
	expect(store.item(device, id)).toEqual(withoutRowid(source.rows.phone_notifications[0]))
	expect(store.event(device, 1)).toEqual(withoutRowid(source.rows.phone_notification_events[0]))
	expect(store.preferences(device)).toEqual(withoutRowid(source.rows.phone_notification_preferences[0]))
	expect(store.command(command)).toEqual(withoutRowid(source.rows.phone_notification_commands[0]))
	expect(store.allocate("nextEventId")).toBe(9001)
})
it("resumes a matching interrupted migration while protecting newer runtime changes", () => {
	const plan = notificationMigrationPlan(dir)
	migratePhoneNotifications(root)
	const path = [...plan.files.keys()].find((path) => path.endsWith("/body.json"))!
	rmSync(join(plan.destination, path + ".bak"))
	rmSync(join(plan.destination, "initialized"))
	migratePhoneNotifications(root)
	migratePhoneNotifications(root, { verify: true })
	const store = createPhoneNotificationStore(plan.destination)
	store.atomic(() => store.saveItem({ ...store.item(device, id)!, searchable_text: "Newer" }))
	closeIncomingNotificationFiles()
	expect(() => migratePhoneNotifications(root)).toThrow("Conflicting/newer")
	expect(createPhoneNotificationStore(plan.destination).item(device, id)?.searchable_text).toBe("Newer")
})
it("preflights all users and preserves damaged or conflicting destinations", () => {
	const other = join(root, "users", "z-conflict", "phone-notifications")
	mkdirSync(other, { recursive: true })
	writeFileSync(join(other, "unexpected.json"), "preserve")
	expect(() => migratePhoneNotifications(root)).toThrow("Conflicting/newer")
	expect(existsSync(join(dir, "phone-notifications"))).toBe(false)
	expect(readFileSync(join(other, "unexpected.json"), "utf8")).toBe("preserve")
	rmSync(join(root, "users", "z-conflict"), { recursive: true })
	migratePhoneNotifications(root)
	const target = join(dir, "phone-notifications", "catalog.json")
	writeFileSync(target, "damaged")
	expect(() => migratePhoneNotifications(root)).toThrow()
	expect(readFileSync(target, "utf8")).toBe("damaged")
})
it("rejects missing sources, orphan records, malformed payloads and incomplete schemas without publication", () => {
	const missing = join(root, "users", "missing")
	mkdirSync(missing)
	writeFileSync(join(missing, ".state.sqlite-wal"), "preserve")
	expect(() => migratePhoneNotifications(root)).toThrow("verify source availability")
	rmSync(missing, { recursive: true })
	db.pragma("foreign_keys=OFF")
	db.prepare("UPDATE phone_notification_commands SET notification_id='unknown'").run()
	expect(() => migratePhoneNotifications(root)).toThrow("Orphan/mismatched")
	db.prepare("UPDATE phone_notification_commands SET notification_id=?").run(id)
	db.prepare("UPDATE phone_notifications SET payload_json='malformed'").run()
	expect(() => migratePhoneNotifications(root)).toThrow()
	expect(existsSync(join(dir, "phone-notifications"))).toBe(false)
	db.exec("DROP TABLE phone_notification_events")
	expect(() => migratePhoneNotifications(root)).toThrow("Incomplete notification source schema")
})
