import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { expect, it } from "vitest"
import { migrateChatRuntimeRecords } from "./migrate-runtime-records"
import { checkpointRecordPath, consumedJobPath, toolResultRecordPath } from "./runtime-records"
import { readChatRecord } from "./file-records"

it("exports file and database results and checkpoint consumption without changing the source", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-runtime-export-"))
	const source = join(root, "legacy.sqlite"),
		chats = join(root, "chats")
	const id = `checkpoint:${"a".repeat(64)}`
	try {
		const writer = new Database(source)
		writer.exec(`CREATE TABLE tool_result_files(id TEXT PRIMARY KEY, session_id TEXT, message_id INTEGER, tool_call_id TEXT, path TEXT, content TEXT, expires_at INTEGER, sha256 TEXT, deleted_at INTEGER);
   CREATE TABLE tool_context_checkpoints(id TEXT, session_id TEXT, job_ids TEXT, created_at INTEGER);
   CREATE TABLE tool_context_consumption(checkpoint_id TEXT, run_id TEXT, consumed_at INTEGER);
   CREATE TABLE tool_context_job_consumption(job_id TEXT, run_id TEXT, result_updated_at INTEGER, consumed_at INTEGER);`)
		const content = "Unicode 😀 exact output"
		mkdirSync(join(root, "tool-results"))
		writeFileSync(join(root, "tool-results", "old.txt"), content)
		for (const [name, stored] of [
			["file", null],
			["fallback", content],
		] as const)
			writer
				.prepare("INSERT INTO tool_result_files VALUES(?,?,?,?,?,?,?,?,NULL)")
				.run(
					name,
					"chat",
					42,
					"call",
					"@/tool-results/old.txt",
					stored,
					999,
					createHash("sha256").update(content).digest("hex"),
				)
		writer.prepare("INSERT INTO tool_context_checkpoints VALUES(?,?,?,?)").run(id, "chat", '["job"]', 1)
		writer.prepare("INSERT INTO tool_context_consumption VALUES(?,?,?)").run(id, "run", 2)
		writer.prepare("INSERT INTO tool_context_job_consumption VALUES(?,?,?,?)").run("job", "run", 3, 4)
		writer.close()
		const original = readFileSync(source)
		const db = new Database(source, { readonly: true })
		try {
			expect(migrateChatRuntimeRecords(db, chats, root)).toBe(4)
			expect(migrateChatRuntimeRecords(db, chats, root, true)).toBe(4)
			expect(readFileSync(source)).toEqual(original)
			expect(readChatRecord(toolResultRecordPath("fallback", chats))).toMatchObject({
				content,
				sessionId: "chat",
				messageId: 42,
			})
			expect(readChatRecord(checkpointRecordPath(id, chats))).toMatchObject({ job_ids: ["job"], presented: true })
			expect(readChatRecord(consumedJobPath("job", chats))).toEqual({ jobId: "job", versions: [3] })
			writeFileSync(toolResultRecordPath("file", chats), "{}")
			expect(() => migrateChatRuntimeRecords(db, chats, root, true)).toThrow("differs")
			writeFileSync(toolResultRecordPath("file", chats), "null")
			expect(() => migrateChatRuntimeRecords(db, chats, root)).toThrow("differs")
			expect(readFileSync(toolResultRecordPath("file", chats), "utf8")).toBe("null")
		} finally {
			db.close()
		}
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
