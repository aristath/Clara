import { createHash } from "node:crypto"
import { toolResultRecords } from "./tool-result-files"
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
      CREATE TABLE tool_result_files(id TEXT PRIMARY KEY, session_id TEXT, message_id INTEGER, tool_call_id TEXT, path TEXT, content TEXT, expires_at INTEGER, sha256 TEXT, deleted_at INTEGER);
      INSERT INTO sessions VALUES('chat'); INSERT INTO messages VALUES(42); INSERT INTO tool_result_files VALUES('result','chat',42,'call','db://tool-results/result','exact output',1000,'${createHash("sha256").update("exact output").digest("hex")}',NULL);`)
		db.close()
		const original = readFileSync(source)
		await migrateUserStateDatabase(source, destination)
		expect(readFileSync(source)).toEqual(original)
		const copied = new Database(destination)
		expect(copied.prepare("SELECT * FROM assets").all()).toEqual([{ id: "asset", filename: "original.png" }])
		expect(toolResultRecords(join(root, "chats"))).toMatchObject([
			{ id: "result", sessionId: "chat", messageId: 42, content: "exact output" },
		])
		expect(
			copied
				.prepare("SELECT name FROM sqlite_master WHERE name IN ('sessions','messages','tool_result_files')")
				.all(),
		).toEqual([])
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
