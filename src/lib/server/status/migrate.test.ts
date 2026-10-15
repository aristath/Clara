import Database from "better-sqlite3"
import { execFileSync } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { migrateStatus } from "./migrate"
import { statusPath } from "./record"

let root: string
const status = { text: "  ☀️ Curious\nUnchanged whitespace  ", updatedAt: 123456789 }
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "status-migration-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
function source(value: unknown = status) {
	const db = new Database(join(root, "app.sqlite"))
	db.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY,value_json TEXT NOT NULL,updated_at INTEGER NOT NULL)")
	if (value !== undefined)
		db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("clara_status", JSON.stringify(value), 42)
	db.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("unrelated", '{"keep":"exactly"}', 99)
	db.close()
}

it("dry-runs without writing, preserves exact status and SQLite bytes, verifies both private files and safely reruns", () => {
	source()
	const before = readFileSync(join(root, "app.sqlite"))
	expect(migrateStatus(root, { dryRun: true }).status).toBe("would-migrate")
	expect(readdirSync(root)).toEqual(["app.sqlite"])
	expect(migrateStatus(root).status).toBe("migrated")
	expect(migrateStatus(root, { verify: true }).status).toBe("verified")
	expect(migrateStatus(root).status).toBe("preserved-existing")
	for (const file of [statusPath(root), statusPath(root) + ".bak"]) {
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(status)
		expect(statSync(file).mode & 0o777).toBe(0o600)
	}
	expect(readFileSync(join(root, "app.sqlite"))).toEqual(before)
})

it("uses the existing empty initial state when the SQLite status is absent", () => {
	source()
	const db = new Database(join(root, "app.sqlite"))
	db.prepare("DELETE FROM app_settings WHERE key='clara_status'").run()
	db.close()
	migrateStatus(root)
	expect(JSON.parse(readFileSync(statusPath(root), "utf8"))).toEqual({ text: "", updatedAt: 0 })
	expect(migrateStatus(root, { verify: true }).status).toBe("verified")
})

it.each([null, [], {}, { text: 42, updatedAt: 1 }, { text: "Valid", updatedAt: null }])(
	"reports malformed source without writing defaults: %j",
	(value) => {
		source(value)
		expect(() => migrateStatus(root)).toThrow("Shared status")
		expect(existsSync(statusPath(root))).toBe(false)
	},
)

it("preserves newer or damaged destination files and reports verification differences", () => {
	source()
	migrateStatus(root)
	const next = { text: "Newer", updatedAt: 999999999 }
	writeFileSync(statusPath(root), JSON.stringify(next))
	expect(migrateStatus(root).status).toBe("preserved-existing")
	expect(() => migrateStatus(root, { verify: true })).toThrow("mismatch")
	expect(JSON.parse(readFileSync(statusPath(root), "utf8"))).toEqual(next)
	writeFileSync(statusPath(root), "broken destination")
	expect(migrateStatus(root).status).toBe("preserved-existing")
	expect(readFileSync(statusPath(root), "utf8")).toBe("broken destination")
})

it("resumes after backup publication without replacing it", () => {
	source()
	mkdirSync(join(root, "shared"))
	writeFileSync(statusPath(root) + ".bak", JSON.stringify(status), { mode: 0o600 })
	const before = readFileSync(statusPath(root) + ".bak")
	expect(migrateStatus(root).status).toBe("migrated")
	expect(readFileSync(statusPath(root) + ".bak")).toEqual(before)
	expect(migrateStatus(root, { verify: true }).status).toBe("verified")
})

it("retains a differing backup and rejects non-private migrated records", () => {
	source()
	mkdirSync(join(root, "shared"))
	writeFileSync(statusPath(root) + ".bak", JSON.stringify({ text: "Newer backup", updatedAt: 2 }), { mode: 0o600 })
	expect(() => migrateStatus(root)).toThrow("backup differs")
	expect(existsSync(statusPath(root))).toBe(false)
	writeFileSync(statusPath(root) + ".bak", JSON.stringify(status))
	migrateStatus(root)
	chmodSync(statusPath(root), 0o644)
	expect(() => migrateStatus(root, { verify: true })).toThrow("private")
})

it("runs all documented CLI modes using native Node without loading the app", () => {
	source()
	const run = (...flags: string[]) =>
		JSON.parse(
			execFileSync(process.execPath, ["scripts/migrate-status.mjs", "--root", root, ...flags], {
				encoding: "utf8",
			}),
		) as { status: string }
	expect(run("--dry-run").status).toBe("would-migrate")
	expect(run().status).toBe("migrated")
	expect(run("--verify").status).toBe("verified")
})
