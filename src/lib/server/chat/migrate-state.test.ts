import Database from "better-sqlite3"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { expect, it } from "vitest"
import { migrateUserStateDatabase } from "./migrate-state"

it("copies unrelated state and removes chat tables without altering the legacy database", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-state-migration-"))
	const source = join(root, "legacy.sqlite"),
		destination = join(root, "state.sqlite")
	try {
		const db = new Database(source)
		db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY); CREATE TABLE messages(id INTEGER PRIMARY KEY);
      CREATE TABLE assets(id TEXT PRIMARY KEY, filename TEXT); INSERT INTO assets VALUES('asset','original.png');
      CREATE TABLE tool_result_files(id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL);
      INSERT INTO sessions VALUES('chat'); INSERT INTO messages VALUES(42); INSERT INTO tool_result_files VALUES('result','chat',42);`)
		db.close()
		const original = readFileSync(source)
		await migrateUserStateDatabase(source, destination)
		expect(readFileSync(source)).toEqual(original)
		const copied = new Database(destination)
		expect(copied.prepare("SELECT * FROM assets").all()).toEqual([{ id: "asset", filename: "original.png" }])
		expect(copied.prepare("SELECT * FROM tool_result_files").all()).toEqual([
			{ id: "result", session_id: "chat", message_id: 42 },
		])
		expect(copied.prepare("PRAGMA foreign_key_list(tool_result_files)").all()).toEqual([])
		expect(copied.prepare("SELECT name FROM sqlite_master WHERE name IN ('sessions','messages')").all()).toEqual([])
		copied.exec("INSERT INTO assets VALUES('new','new.png')")
		copied.close()
		await migrateUserStateDatabase(source, destination)
		const reopened = new Database(destination)
		expect(reopened.prepare("SELECT COUNT(*) AS count FROM assets").get()).toEqual({ count: 2 })
		reopened.close()
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
