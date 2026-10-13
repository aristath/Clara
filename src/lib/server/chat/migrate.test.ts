import Database from "better-sqlite3"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { migrateChatDatabase } from "./migrate"
import { parseMarkdownChat } from "./markdown"
import { FileChatStore } from "./file-store"

const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-chat-migration-"))
	directories.push(root)
	const source = join(root, "legacy.sqlite")
	const destination = join(root, "chats")
	const db = new Database(source)
	db.exec(`
		CREATE TABLE sessions(id TEXT PRIMARY KEY, name TEXT, name_source TEXT, created_at INTEGER, updated_at INTEGER, agent_id TEXT, archived_at INTEGER, meta TEXT);
		CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER, state TEXT, kind TEXT, finalized_at INTEGER);
		CREATE TABLE reactions(message_id INTEGER, type TEXT);
		CREATE TABLE chat_message_queue(message_id INTEGER, request_id TEXT, created_at INTEGER);
	`)
	const session = db.prepare("INSERT INTO sessions VALUES (?,?,?,1000,2000,NULL,?,?)")
	session.run("public", "Public discussion", "manual", null, "{}")
	session.run("archived", "Archived discussion", "manual", 2000, "{}")
	session.run(
		"private",
		"Private discussion",
		"manual",
		null,
		JSON.stringify({ privacy: { private: true, password: { hash: "existing-verifier", salt: "existing-salt" } } }),
	)
	session.run(
		"system_autonomy_user_user-1",
		"Internal discussion",
		"manual",
		null,
		JSON.stringify({ system: { kind: "autonomy" } }),
	)
	session.run("empty", "Empty discussion", "pending", null, "{}")
	const message = db.prepare("INSERT INTO messages VALUES (?,?,?,?,1001,?,?,1002)")
	message.run(1, "public", "user", "Original plain text\n=== CHAT DIVIDER: quoted", "final", "raw")
	message.run(
		2,
		"public",
		"assistant",
		JSON.stringify({
			version: 2,
			parts: [
				{ type: "text", text: "<think>Reasoning</think>Reply" },
				{ type: "tool_call", id: "call1", name: "inspect", args: { path: "/existing" } },
				{ type: "tool_result", id: "call1", name: "inspect", result: "Succeeded" },
			],
		}),
		"final",
		"raw",
	)
	message.run(3, "archived", "user", "Archived text", "final", "raw")
	message.run(4, "private", "user", "Private text", "final", "raw")
	message.run(5, "system_autonomy_user_user-1", "assistant", "Internal work", "streaming", "raw")
	message.run(6, "public", "assistant", "Old continuity summary", "final", "summary")
	db.prepare("INSERT INTO reactions VALUES(?,?)").run(2, "heart")
	db.prepare("INSERT INTO chat_message_queue VALUES(?,?,1000)").run(1, "request-1")
	db.close()
	return { source, destination }
}

describe("read-only chat migration", () => {
	it("migrates public, archived, private, internal and empty conversations without touching SQLite", () => {
		const { source, destination } = fixture()
		const original = readFileSync(source)
		const report = migrateChatDatabase(source, destination)
		expect(report).toMatchObject({
			conversations: 5,
			messages: 6,
			archived: 1,
			private: 1,
			summaries: 1,
			written: 5,
			verified: 5,
		})
		expect(readFileSync(source)).toEqual(original)
		const chat = parseMarkdownChat(readFileSync(join(destination, "public.md"), "utf8"))
		expect(chat.messages.map((message) => message.id)).toEqual([1, 2, 6])
		expect(chat.messages[0].request_id).toBe("request-1")
		expect(chat.messages[1].reaction).toBe("heart")
		expect(chat.messages[2].kind).toBe("summary")
		expect(readFileSync(join(destination, "public.md"), "utf8")).toContain(" - CONTEXT-SUMMARY - ")
		expect(parseMarkdownChat(readFileSync(join(destination, "private.md"), "utf8")).metadata.meta).toEqual({
			privacy: { private: true, password: { hash: "existing-verifier", salt: "existing-salt" } },
		})
		expect(
			parseMarkdownChat(readFileSync(join(destination, "system_autonomy_user_user-1.md"), "utf8")).messages[0].state,
		).toBe("streaming")
	})

	it("supports dry runs, exact verification and resumable imports without overwriting files", () => {
		const { source, destination } = fixture()
		expect(migrateChatDatabase(source, destination, { dryRun: true }).written).toBe(0)
		expect(() => migrateChatDatabase(source, destination, { verifyOnly: true })).toThrow(/missing/)
		migrateChatDatabase(source, destination)
		expect(migrateChatDatabase(source, destination)).toMatchObject({ written: 0, verified: 5 })
		expect(migrateChatDatabase(source, destination, { verifyOnly: true })).toMatchObject({
			written: 0,
			verified: 5,
		})
		rmSync(join(destination, "archived.md"))
		expect(migrateChatDatabase(source, destination)).toMatchObject({ written: 1, verified: 5 })
		expect(readdirSync(destination).filter((name) => name.endsWith(".md"))).toHaveLength(5)
	})

	it("refuses to overwrite a migrated chat edited after the import", () => {
		const { source, destination } = fixture()
		migrateChatDatabase(source, destination)
		const path = join(destination, "public.md")
		const edited = readFileSync(path, "utf8").replace("Original plain text", "Changed after migration")
		writeFileSync(path, edited)
		expect(() => migrateChatDatabase(source, destination)).toThrow(/refusing to overwrite/)
		expect(readFileSync(path, "utf8")).toBe(edited)
	})

	it("reports orphaned messages rather than declaring an incomplete migration successful", () => {
		const { source, destination } = fixture()
		const db = new Database(source)
		db.prepare("INSERT INTO messages VALUES(99,'missing','user','Unowned',1001,'final','raw',1002)").run()
		db.close()
		expect(() => migrateChatDatabase(source, destination)).toThrow(/without a conversation/)
	})

	it("runs the CLI for every user and verifies the written archives through the same codec", () => {
		const { source, destination } = fixture()
		const root = join(destination, "data-root")
		for (const user of ["user-1", "user-2"]) {
			const directory = join(root, "users", user)
			mkdirSync(directory, { recursive: true })
			copyFileSync(source, join(directory, ".sessions.sqlite"))
		}
		const command = ["scripts/migrate-chats.mjs", "--root", root]
		const output = execFileSync(process.execPath, command, { encoding: "utf8" })
		const reports = output
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { user: string; written: number; conversations: number })
		expect(reports.map((report) => report.user)).toEqual(["user-1", "user-2"])
		expect(reports.every((report) => report.written === 5 && report.conversations === 5)).toBe(true)
		const verified = execFileSync(process.execPath, [...command, "--verify"], { encoding: "utf8" })
		expect(verified).toContain('"verified":5')
	})

	it("preserves original attachment fields, false flags, extra metadata and JSON-looking plain text", () => {
		const { source, destination } = fixture()
		const db = new Database(source)
		const parts = [
			{ type: "text", text: "<think>Thought</think>Reply", source: "speech", legacy_label: "Original label" },
			{
				type: "image",
				assetId: "image-id",
				filename: "portrait.png",
				mimeType: "image/png",
				url: "/original/path",
				legacy_caption: "Preserve this",
				width: 1024,
			},
			{ type: "tool_result", id: "call", name: "inspect", result: "Exact result", isError: false },
		]
		db.prepare("UPDATE messages SET content=? WHERE id=2").run(JSON.stringify({ version: 2, parts }))
		db.prepare("UPDATE messages SET content=? WHERE id=1").run('{"a":"JSON-looking user text"}')
		db.close()
		migrateChatDatabase(source, destination)
		const chat = parseMarkdownChat(readFileSync(join(destination, "public.md"), "utf8"))
		expect(chat.messages[0].content.parts).toEqual([{ type: "text", text: '{"a":"JSON-looking user text"}' }])
		expect(chat.messages[1].content).toEqual({ version: 2, parts })
	})

	it("preserves the SQLite allocation watermark after higher message IDs have been deleted", () => {
		const { source, destination } = fixture()
		const db = new Database(source)
		db.prepare("INSERT INTO messages VALUES(99,'public','user','Deleted message',1001,'final','raw',1002)").run()
		db.prepare("DELETE FROM messages WHERE id=99").run()
		db.close()
		expect(migrateChatDatabase(source, destination).messageSequence).toBe(99)
		const files = new FileChatStore(destination)
		expect(files.appendMessage("public", "user", "Next message")?.id).toBe(100)
	})
})

it("migrates a large legacy phone revision ledger without replaying every streaming update", () => {
	const { source, destination } = fixture()
	const db = new Database(source)
	db.exec(`CREATE TABLE sync_updates(seq INTEGER PRIMARY KEY, entity TEXT, id INTEGER);
    WITH RECURSIVE revisions(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM revisions WHERE n<190000)
    INSERT INTO sync_updates SELECT n,'messages',2 FROM revisions;`)
	db.close()
	const original = readFileSync(source)
	migrateChatDatabase(source, destination)
	const index = JSON.parse(readFileSync(join(destination, ".sync", "messages.json"), "utf8")) as {
		sequence: number
		updates: { id: number; seq: number }[]
	}
	expect(index.sequence).toBe(190000)
	expect(index.updates).toEqual([{ id: 2, seq: 190000 }])
	expect(migrateChatDatabase(source, destination, { verifyOnly: true }).verified).toBe(5)
	expect(readFileSync(source)).toEqual(original)
}, 15000)
