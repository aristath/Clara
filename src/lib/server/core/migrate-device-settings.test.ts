import Database from "better-sqlite3"
import { execFileSync } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { migrateDeviceSettings } from "./migrate-device-settings"

let root: string, db: Database.Database
const settings = {
	llmBaseUrl: "",
	llmApiKey: "  credential\n",
	defaultModel: "model",
	audioAutoPlay: false,
	speechVolume: 0,
	reasoningLevels: [],
	defaultReasoningEffort: "",
	wakeWord: { enabled: false, sessionId: "", phrase: "Clara", threshold: 0 },
	toolPermissions: { profiles: { chat: { default: "allow", tools: {} } } },
	mcpServers: [{ name: "private", env: { TOKEN: "private-token" }, args: [] }],
	memoryStore: { mem0: { userId: "clara", collectionName: "existing" } },
	futureSetting: { enabled: false, count: 0, text: "", nothing: null },
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "settings-migration-"))
	db = new Database(join(root, "app.sqlite"))
	db.pragma("journal_mode = WAL")
	db.exec(
		"CREATE TABLE app_settings (key TEXT PRIMARY KEY,value_json TEXT,updated_at INTEGER); CREATE TABLE untouched (content TEXT)",
	)
	db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("device_settings", JSON.stringify(settings), 123)
	db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("auth_secret", JSON.stringify("keep-secret"), 456)
	db.prepare("INSERT INTO untouched VALUES(?)").run("keep everything")
})
afterEach(() => {
	db.close()
	rmSync(root, { recursive: true, force: true })
})
const path = () => join(root, "shared/settings.json")

describe("offline device settings migration", () => {
	it("dry-runs without creating files, migrates all values exactly, and leaves the complete SQLite database and WAL unchanged", () => {
		const source = readFileSync(join(root, "app.sqlite")),
			wal = readFileSync(join(root, "app.sqlite-wal"))
		expect(migrateDeviceSettings(root, { dryRun: true }).status).toBe("would-migrate")
		expect(existsSync(join(root, "shared"))).toBe(false)
		expect(migrateDeviceSettings(root).status).toBe("migrated")
		for (const file of [path(), `${path()}.bak`]) {
			expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(settings)
			expect(statSync(file).mode & 0o777).toBe(0o600)
		}
		expect(migrateDeviceSettings(root, { verify: true }).status).toBe("verified")
		expect(migrateDeviceSettings(root).status).toBe("preserved-existing")
		expect(readFileSync(join(root, "app.sqlite"))).toEqual(source)
		expect(readFileSync(join(root, "app.sqlite-wal"))).toEqual(wal)
		expect(db.prepare("SELECT * FROM app_settings ORDER BY key").all()).toEqual([
			{ key: "auth_secret", value_json: JSON.stringify("keep-secret"), updated_at: 456 },
			{ key: "device_settings", value_json: JSON.stringify(settings), updated_at: 123 },
		])
		expect(db.prepare("SELECT * FROM untouched").all()).toEqual([{ content: "keep everything" }])
	})

	it("preserves an existing destination even when it differs or is damaged, and verifies without repairing it", () => {
		migrateDeviceSettings(root)
		writeFileSync(path(), "unreadable existing file")
		expect(migrateDeviceSettings(root).status).toBe("preserved-existing")
		expect(() => migrateDeviceSettings(root, { verify: true })).toThrow()
		expect(readFileSync(path(), "utf8")).toBe("unreadable existing file")
	})

	it("resumes after publishing only the backup and refuses to overwrite a different backup", () => {
		mkdirSync(join(root, "shared"))
		writeFileSync(`${path()}.bak`, JSON.stringify({ other: true }), { mode: 0o600 })
		expect(() => migrateDeviceSettings(root)).toThrow("Existing backup differs")
		expect(existsSync(path())).toBe(false)
		writeFileSync(`${path()}.bak`, JSON.stringify(settings))
		expect(migrateDeviceSettings(root).status).toBe("migrated")
		expect(migrateDeviceSettings(root, { verify: true }).status).toBe("verified")
	})

	it("rejects a damaged source instead of replacing its configuration with defaults", () => {
		db.prepare("UPDATE app_settings SET value_json=? WHERE key='device_settings'").run("[broken credential")
		expect(() => migrateDeviceSettings(root)).toThrow("Device settings must contain a JSON object")
		expect(existsSync(join(root, "shared"))).toBe(false)
	})

	it.each([
		{ llmApiKey: null, mcpServers: "invalid" },
		{ mcpServers: [{ command: "unused" }] },
		{ memoryStore: { mem0: { embeddingApiKey: null } } },
	])("rejects malformed fields without creating files or changing SQLite: %j", (value) => {
		const invalid = JSON.stringify(value)
		db.prepare("UPDATE app_settings SET value_json=? WHERE key='device_settings'").run(invalid)
		expect(() => migrateDeviceSettings(root)).toThrow("Invalid device settings field")
		expect(existsSync(join(root, "shared"))).toBe(false)
		expect(db.prepare("SELECT value_json FROM app_settings WHERE key='device_settings'").get()).toEqual({
			value_json: invalid,
		})
	})

	it("initializes an explicitly empty configuration when the old installation has no device settings row", () => {
		db.prepare("DELETE FROM app_settings WHERE key='device_settings'").run()
		expect(migrateDeviceSettings(root).status).toBe("migrated")
		expect(JSON.parse(readFileSync(path(), "utf8"))).toEqual({})
		expect(migrateDeviceSettings(root, { verify: true }).status).toBe("verified")
	})

	it("verification checks both the backup and private permissions", () => {
		migrateDeviceSettings(root)
		chmodSync(path(), 0o644)
		expect(() => migrateDeviceSettings(root, { verify: true })).toThrow("private")
		chmodSync(path(), 0o600)
		writeFileSync(`${path()}.bak`, "{}")
		expect(() => migrateDeviceSettings(root, { verify: true })).toThrow("mismatch")
	})

	it("runs the documented CLI against a fixture with dry-run and verification modes without printing credentials", () => {
		const run = (...args: string[]) =>
			JSON.parse(
				execFileSync(
					process.execPath,
					[resolve("scripts/migrate-device-settings.mjs"), "--root", root, ...args],
					{
						encoding: "utf8",
					},
				),
			) as { status: string }
		expect(run("--dry-run").status).toBe("would-migrate")
		expect(readdirSync(root)).not.toContain("shared")
		expect(run().status).toBe("migrated")
		expect(run("--verify").status).toBe("verified")
		expect(JSON.stringify(run("--verify"))).not.toContain("credential")
	})
})
