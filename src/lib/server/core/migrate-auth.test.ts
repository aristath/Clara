import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { afterEach, beforeEach, expect, it } from "vitest"
import { migrateAuth } from "./migrate-auth"
import { SecurityFiles, parseDeviceRegistry } from "./security-records"
import { buildPairedDevicesStore } from "../edge/devices"

let root: string, db: Database.Database
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-auth-migration-"))
	db = new Database(join(root, "app.sqlite"))
	db.exec(`CREATE TABLE app_settings(key TEXT PRIMARY KEY,value_json TEXT,updated_at INTEGER);
		CREATE TABLE paired_devices(id INTEGER PRIMARY KEY AUTOINCREMENT,pubkey TEXT UNIQUE,label TEXT,user TEXT,token TEXT,last_endpoint TEXT,created_at INTEGER,last_seen INTEGER,revoked INTEGER);
		CREATE TABLE unrelated(content TEXT); INSERT INTO unrelated VALUES('retain');`)
	db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run(
		"auth_secret",
		JSON.stringify("existing-signing-secret-12345678901234567890"),
		123,
	)
	db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run(
		"auth_attempts",
		JSON.stringify({ "user-1": { failures: 3, lockedUntil: 90000, updatedAt: 1000 } }),
		456,
	)
	db.prepare("INSERT INTO paired_devices VALUES(?,?,?,?,?,?,?,?,?)").run(
		7,
		"public-key",
		"Phone ☀️",
		"user-1",
		"original-token",
		"192.0.2.1",
		100,
		200,
		1,
	)
	db.prepare("UPDATE sqlite_sequence SET seq=50 WHERE name='paired_devices'").run()
})
afterEach(() => {
	db.close()
	rmSync(root, { recursive: true, force: true })
})
const path = (name = "auth") => join(root, "shared", `${name}.json`)
const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"))

it("rehearses exact read-only migration, verification, private files and reruns", () => {
	const hash = () =>
		createHash("sha256")
			.update(readFileSync(join(root, "app.sqlite")))
			.digest("hex")
	const before = hash()
	expect(migrateAuth(root, { dryRun: true }).records.every((record) => record.status === "would-migrate")).toBe(true)
	expect(existsSync(join(root, "shared"))).toBe(false)
	migrateAuth(root)
	expect(migrateAuth(root, { verify: true }).records.every((record) => record.status === "verified")).toBe(true)
	expect(read(path())).toMatchObject({
		secret: "existing-signing-secret-12345678901234567890",
		secretUpdatedAt: 123,
		attemptsUpdatedAt: 456,
		attempts: { "user-1": { failures: 3, lockedUntil: 90000, updatedAt: 1000 } },
	})
	expect(read(path("paired-devices"))).toMatchObject({
		nextId: 51,
		devices: [
			{
				id: 7,
				pubkey: "public-key",
				label: "Phone ☀️",
				token: "original-token",
				revoked: 1,
				last_seen: 200,
				last_endpoint: "192.0.2.1",
			},
		],
	})
	expect(migrateAuth(root).records.every((record) => record.status === "preserved-existing")).toBe(true)
	expect(hash()).toBe(before)
	expect(db.prepare("SELECT content FROM unrelated").get()).toEqual({ content: "retain" })
	const devices = buildPairedDevicesStore(new SecurityFiles(root))
	expect(devices.findDeviceByToken("original-token")).toBeNull()
	expect(devices.registerDevice("new-key", "New", "user-2")).toBe(51)
})
it("preserves legitimate missing initial values without minting credentials during migration", () => {
	db.exec("DELETE FROM app_settings; DELETE FROM paired_devices; DELETE FROM sqlite_sequence")
	migrateAuth(root)
	migrateAuth(root, { verify: true })
	expect(read(path())).toMatchObject({ secret: null, attempts: {}, secretUpdatedAt: null, attemptsUpdatedAt: null })
	expect(read(path("paired-devices"))).toMatchObject({ nextId: 1, devices: [] })
})
it.each(["auth_secret", "auth_attempts"])(
	"reports malformed %s without exposing the source or writing files",
	(key) => {
		db.prepare("UPDATE app_settings SET value_json=? WHERE key=?").run("credential-secret-corrupted", key)
		expect(() => migrateAuth(root)).toThrow(/Malformed SQLite/)
		try {
			migrateAuth(root)
		} catch (error) {
			expect(String(error)).not.toContain("credential-secret-corrupted")
		}
		expect(existsSync(join(root, "shared"))).toBe(false)
	},
)
it.each(["auth", "paired-devices"])("resumes interruption after %s backup publication", (name) => {
	migrateAuth(root)
	rmSync(path(name))
	if (name === "auth") {
		rmSync(path("paired-devices"))
		rmSync(path("paired-devices") + ".bak")
	}
	migrateAuth(root)
	expect(() => migrateAuth(root, { verify: true })).not.toThrow()
})
it("does not overwrite a newer destination when completing the other file", () => {
	migrateAuth(root)
	const files = new SecurityFiles(root)
	files.updateAuth((record) => {
		record.attempts = {}
	})
	const before = readFileSync(path(), "utf8")
	rmSync(path("paired-devices"))
	rmSync(path("paired-devices") + ".bak")
	migrateAuth(root)
	expect(readFileSync(path(), "utf8")).toBe(before)
	expect(() => migrateAuth(root, { verify: true })).toThrow("mismatch")
})
it("preflights both destinations and rejects a conflicting recovery copy without partial writes", () => {
	migrateAuth(root)
	rmSync(path())
	rmSync(path() + ".bak")
	rmSync(path("paired-devices"))
	const backup = path("paired-devices") + ".bak",
		record = parseDeviceRegistry(read(backup))
	record.nextId++
	writeFileSync(backup, JSON.stringify(record))
	expect(() => migrateAuth(root)).toThrow("differs from SQLite")
	expect(existsSync(path())).toBe(false)
})
it("preserves damaged existing primaries and verifies values and permissions", () => {
	migrateAuth(root)
	writeFileSync(path(), "broken")
	expect(migrateAuth(root).records[0].status).toBe("preserved-existing")
	expect(readFileSync(path(), "utf8")).toBe("broken")
	expect(() => migrateAuth(root, { verify: true })).toThrow()
	writeFileSync(path(), readFileSync(path() + ".bak"))
	chmodSync(path(), 0o644)
	expect(() => migrateAuth(root, { verify: true })).toThrow("private")
})
it("runs all CLI modes in native Node without application aliases or printing credentials", () => {
	for (const args of [["--dry-run"], [], ["--verify"]]) {
		const result = spawnSync(process.execPath, [resolve("scripts/migrate-auth.mjs"), "--root", root, ...args], {
			encoding: "utf8",
		})
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout).not.toContain("original-token")
		expect((JSON.parse(result.stdout) as { records: unknown[] }).records).toHaveLength(2)
	}
})
