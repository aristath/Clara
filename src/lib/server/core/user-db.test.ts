import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect } from "vitest"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
import { autonomySessionMetadata } from "../chat/internal-sessions"
import { getSessionsHandle, createSessionsDb } from "./user-db"

describe("createSessionsDb", () => {
	it("adds nullable asset provenance to legacy databases without changing existing files", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-media-provenance-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const legacy = new Database(path)
			legacy.exec(`CREATE TABLE assets (
				id TEXT PRIMARY KEY, storage_key TEXT NOT NULL, filename TEXT NOT NULL,
				mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
				width INTEGER, height INTEGER, source TEXT, created_at INTEGER NOT NULL
			);
			INSERT INTO assets VALUES ('old', 'old.txt', 'Old.txt', 'text/plain', 7, 'hash', NULL, NULL, 'tool', 1000)`)
			legacy.close()
			for (let pass = 0; pass < 2; pass++) {
				const migrated = createSessionsDb(path)
				expect(migrated.stmts.getAsset.get("old")).toMatchObject({
					id: "old",
					storage_key: "old.txt",
					filename: "Old.txt",
					created_at: 1000,
					provenance: null,
				})
				expect(() => migrated.db.prepare("UPDATE assets SET provenance = ?").run("invalid JSON")).toThrow()
				migrated.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
	it("creates schema and basic CRUD works", () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "first", now, now, null)
		const row = stmts.getSession.get("s1") as { name: string; meta: string }
		expect(row.name).toBe("first")
		expect(row.meta).toBe("{}")
	})

	it("adds metadata to existing session databases without changing sessions", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-session-meta-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const legacy = new Database(path)
			legacy.exec(`
				CREATE TABLE sessions (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					agent_id TEXT
				);
				INSERT INTO sessions VALUES ('legacy', 'Legacy chat', 1, 2, NULL);
			`)
			legacy.close()

			const migrated = createSessionsDb(path)
			expect(migrated.stmts.getSession.get("legacy")).toMatchObject({ name: "Legacy chat", meta: "{}" })
			migrated.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("adds non-destructive context tables without rewriting existing history", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-context-schema-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const legacy = new Database(path)
			legacy.pragma("foreign_keys = ON")
			legacy.exec(`
				CREATE TABLE sessions (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					agent_id TEXT
				);
				CREATE TABLE messages (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
					role TEXT NOT NULL,
					content TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				CREATE TABLE reactions (
					message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
					type TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					processed INTEGER NOT NULL DEFAULT 0
				);
				CREATE TABLE message_embeddings (
					message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
					model TEXT NOT NULL,
					dim INTEGER NOT NULL,
					embedding BLOB NOT NULL,
					content_hash TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				INSERT INTO sessions VALUES ('legacy', 'Legacy', 1, 2, NULL);
				INSERT INTO messages (id, session_id, role, content, created_at)
				VALUES (41, 'legacy', 'user', '{"version":1,"parts":[{"type":"text","text":"exact"}]}', 3);
				INSERT INTO reactions VALUES (41, 'heart', 4, 0);
				INSERT INTO message_embeddings VALUES (41, 'embed', 1, X'00000000', 'hash', 5);
			`)
			legacy.close()

			const migrated = createSessionsDb(path)
			try {
				const message = migrated.db.prepare(`SELECT * FROM messages WHERE id = 41`).get() as Record<
					string,
					unknown
				>
				expect(message).toMatchObject({
					id: 41,
					session_id: "legacy",
					role: "user",
					content: '{"version":1,"parts":[{"type":"text","text":"exact"}]}',
					created_at: 3,
					kind: "raw",
					state: "final",
				})
				expect(migrated.db.prepare(`SELECT * FROM reactions WHERE message_id = 41`).get()).toBeTruthy()
				expect(migrated.db.prepare(`SELECT * FROM message_embeddings WHERE message_id = 41`).get()).toBeTruthy()
				expect(migrated.stmts.searchRawMessagesLexically.all('"exact"', 10)).toMatchObject([{ id: 41 }])
				const tables = migrated.db
					.prepare(
						`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN
						 ('message_summaries', 'summary_sources', 'summary_raw_sources', 'context_snapshots',
						  'context_snapshot_items', 'session_context_state', 'tool_result_files') ORDER BY name`,
					)
					.all() as { name: string }[]
				expect(tables.map((row) => row.name)).toEqual([
					"context_snapshot_items",
					"context_snapshots",
					"message_summaries",
					"session_context_state",
					"summary_raw_sources",
					"summary_sources",
					"tool_result_files",
				])
				expect(
					(migrated.db.prepare(`PRAGMA table_info(tool_result_files)`).all() as { name: string }[]).map(
						(column) => column.name,
					),
				).toContain("content")
			} finally {
				migrated.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("bumpSession updates updated_at without touching name", () => {
		const { stmts } = createSessionsDb(":memory:")
		const t0 = 1000
		stmts.insertSession.run("s1", "first", t0, t0, null)
		stmts.bumpSession.run(2000, "s1")
		const row = stmts.getSession.get("s1") as { name: string; updated_at: number }
		expect(row.name).toBe("first")
		expect(row.updated_at).toBe(2000)
	})

	it("does not let a newer system notification replace the latest chat activity", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("chat", "Chat", 1, 1, null)
		stmts.insertSession.run(SYSTEM_NOTIFICATIONS_SESSION_ID, SYSTEM_NOTIFICATIONS_SESSION_ID, 1, 1, null)
		stmts.insertMessage.run("chat", "user", "hello", 100)
		stmts.insertMessage.run(SYSTEM_NOTIFICATIONS_SESSION_ID, "assistant", "notice", 200)

		expect(stmts.getLatestMessageActivity.get()).toEqual({ latest: 100 })
		db.close()
	})

	it("reports no latest chat activity when only system notifications exist", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run(SYSTEM_NOTIFICATIONS_SESSION_ID, SYSTEM_NOTIFICATIONS_SESSION_ID, 1, 1, null)
		stmts.insertMessage.run(SYSTEM_NOTIFICATIONS_SESSION_ID, "assistant", "notice", 200)

		expect(stmts.getLatestMessageActivity.get()).toEqual({ latest: null })
		db.close()
	})

	it("keeps autonomy sessions internal while making their messages searchable", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("autonomy", "Generic autonomy", 1, 1, null)
		stmts.updateSessionMeta.run(JSON.stringify(autonomySessionMetadata("generic", "clara")), 1, "autonomy")
		stmts.insertMessage.run("autonomy", "user", "heartbeat context long enough to embed", 100)
		stmts.insertRunRecord.run("autonomy-run", "Scheduled chat", "autonomy", "done", null, null, 100, 100)

		expect(stmts.listSessions.all()).toEqual([])
		expect(stmts.getLatestMessageActivity.get()).toEqual({ latest: null })
		expect(
			(stmts.listRecentMessagesForEmbedding.all(1000, 10) as { session_id: string }[]).map(
				(row) => row.session_id,
			),
		).toEqual(["autonomy"])
		expect(
			(stmts.searchRawMessagesLexically.all('"heartbeat"', 10) as { session_id: string }[]).map(
				(row) => row.session_id,
			),
		).toEqual(["autonomy"])
		expect(stmts.listMemoryReviewSessions.all(1000, 10)).toEqual([])
		expect(stmts.listRunRecords.all(10)).toEqual([])
		expect(stmts.getRunRecord.get("autonomy-run")).toBeUndefined()
		db.close()
	})

	it("listSessions orders by updated_at DESC", () => {
		const { stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("a", "A", 1000, 1000, null)
		stmts.insertSession.run("b", "B", 1000, 2000, null)
		stmts.insertSession.run("c", "C", 1000, 1500, null)
		const rows = stmts.listSessions.all() as { id: string }[]
		expect(rows.map((r) => r.id)).toEqual(["b", "c", "a"])
	})

	it("uses every non-empty raw message for transcript chronology and session previews", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("s1", "Chat", 1000, 1000, null)
		stmts.insertMessage.run("s1", "user", "first", 2000)
		stmts.insertMessage.run("s1", "assistant", "second", 1000)
		db.prepare(
			`INSERT INTO messages (session_id, role, content, kind, state, finalized_at, created_at)
			 VALUES ('s1', 'assistant', 'internal summary', 'summary', 'final', 3, 3)`,
		).run()
		stmts.insertStreamingMessage.run("s1", "assistant", "unfinished", 4)
		stmts.insertStreamingMessage.run("s1", "assistant", '{"version":1,"parts":[]}', 5)

		const messages = stmts.loadMessages.all("s1") as { content: string }[]
		const allMessages = stmts.loadAllMessages.all("s1") as { content: string }[]
		const session = (stmts.listSessions.all() as { latest_message: string }[])[0]

		expect(messages.map((message) => message.content)).toEqual(["first", "second", "unfinished"])
		expect(allMessages.map((message) => message.content)).toEqual([
			"first",
			"second",
			"internal summary",
			"unfinished",
			'{"version":1,"parts":[]}',
		])
		expect(session.latest_message).toBe("unfinished")
		expect(
			(stmts.listRecentMessagesForEmbedding.all(10_000, 10) as { content: string }[]).map((row) => row.content),
		).toEqual(["second", "first"])
	})

	it("stores run lifecycle records without a second durable token log", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertRunRecord.run("r1", "Chat", "s1", "running", null, null, now, now)
		stmts.updateRunRecord.run("done", "ok", null, now + 1, "r1")

		const runs = stmts.listRunRecords.all(10) as { id: string; status: string }[]
		expect(runs).toMatchObject([{ id: "r1", status: "done" }])
		expect(
			db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_run_events'`).get(),
		).toBeUndefined()
	})

	it("leaves legacy durable run events untouched when reopening an existing database", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-legacy-run-events-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createSessionsDb(path)
			original.db.exec(`
				CREATE TABLE chat_run_events (
				 id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, event_type TEXT NOT NULL,
				 payload TEXT NOT NULL, created_at INTEGER NOT NULL
				);
				INSERT INTO chat_run_events VALUES (7, 'old-run', 'chunk', '{"text":"history"}', 1000);
			`)
			original.db.close()

			const reopened = createSessionsDb(path)
			try {
				expect(reopened.db.prepare(`SELECT * FROM chat_run_events WHERE id = 7`).get()).toMatchObject({
					run_id: "old-run",
					event_type: "chunk",
					payload: '{"text":"history"}',
				})
			} finally {
				reopened.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("keeps finalized raw messages in the local full-text recovery index", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("s1", "Chat", 1, 1, null)
		const raw = Number(stmts.insertMessage.run("s1", "user", "yellow curtains", 2).lastInsertRowid)
		const streaming = Number(
			stmts.insertStreamingMessage.run("s1", "assistant", "unfinished yellow", 3).lastInsertRowid,
		)
		db.prepare(
			`INSERT INTO messages (session_id, role, content, kind, state, finalized_at, created_at)
			 VALUES ('s1', 'assistant', 'yellow internal summary', 'summary', 'final', 4, 4)`,
		).run()

		expect((stmts.searchRawMessagesLexically.all('"yellow"', 10) as { id: number }[]).map((row) => row.id)).toEqual(
			[raw],
		)

		stmts.finalizeMessage.run(5, streaming)

		expect(
			(stmts.searchRawMessagesLexically.all('"unfinished"', 10) as { id: number }[]).map((row) => row.id),
		).toEqual([streaming])
	})

	it("caches embedding eligibility and content hashes only for finalized raw messages", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("s1", "Chat", 1, 1, null)
		const initialContent = JSON.stringify({
			version: 2,
			parts: [{ type: "text", text: "A message   long enough to embed." }],
		})
		const messageId = Number(stmts.insertStreamingMessage.run("s1", "assistant", initialContent, 2).lastInsertRowid)

		expect(
			db
				.prepare(`SELECT embedding_text_length, embedding_content_hash FROM messages WHERE id = ?`)
				.get(messageId),
		).toEqual({ embedding_text_length: null, embedding_content_hash: null })

		stmts.finalizeMessage.run(3, messageId)
		expect(
			db
				.prepare(`SELECT embedding_text_length, embedding_content_hash FROM messages WHERE id = ?`)
				.get(messageId),
		).toEqual({
			embedding_text_length: "A message long enough to embed.".length,
			embedding_content_hash: createHash("sha256").update("A message   long enough to embed.").digest("hex"),
		})

		const updatedContent = JSON.stringify({
			version: 2,
			parts: [{ type: "text", text: "Updated embedding content." }],
		})
		stmts.updateMessageContent.run(updatedContent, messageId)
		expect(
			db
				.prepare(`SELECT embedding_text_length, embedding_content_hash FROM messages WHERE id = ?`)
				.get(messageId),
		).toEqual({
			embedding_text_length: "Updated embedding content.".length,
			embedding_content_hash: createHash("sha256").update("Updated embedding content.").digest("hex"),
		})
		db.close()
	})

	it("retains tool-file expiry metadata after explicit message or session deletion", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("s1", "Chat", 1, 1, null)
		const messageId = Number(stmts.insertMessage.run("s1", "assistant", "result", 2).lastInsertRowid)
		db.prepare(
			`INSERT INTO tool_result_files
			 (id, session_id, message_id, tool_call_id, path, sha256, size_bytes, estimated_tokens, created_at, expires_at)
			 VALUES ('file-1', 's1', ?, 'call-1', '@/tool-results/file-1.txt', 'hash', 1, 1, 2, 3)`,
		).run(messageId)

		stmts.deleteSession.run("s1")

		expect(db.prepare(`SELECT session_id, message_id FROM tool_result_files WHERE id = 'file-1'`).get()).toEqual({
			session_id: null,
			message_id: null,
		})
	})

	it("migrates cascading tool-file metadata links without losing registered files", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-tool-file-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createSessionsDb(path)
			original.stmts.insertSession.run("s1", "Chat", 1, 1, null)
			const messageId = Number(original.stmts.insertMessage.run("s1", "assistant", "result", 2).lastInsertRowid)
			original.db.pragma("foreign_keys = OFF")
			original.db.exec(`
				DROP TABLE tool_result_files;
				CREATE TABLE tool_result_files (
				 id TEXT PRIMARY KEY,
				 session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
				 message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
				 tool_call_id TEXT NOT NULL, path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL,
				 size_bytes INTEGER NOT NULL, estimated_tokens INTEGER NOT NULL,
				 created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, deleted_at INTEGER
				);
			`)
			original.db
				.prepare(
					`INSERT INTO tool_result_files VALUES ('file-1', 's1', ?, 'call', '@/tool-results/file.txt', 'hash', 1, 1, 2, 3, NULL)`,
				)
				.run(messageId)
			original.db.close()

			const migrated = createSessionsDb(path)
			try {
				expect(migrated.db.prepare(`SELECT id, session_id, message_id FROM tool_result_files`).get()).toEqual({
					id: "file-1",
					session_id: "s1",
					message_id: messageId,
				})
				expect(
					(
						migrated.db.prepare(`PRAGMA foreign_key_list(tool_result_files)`).all() as {
							on_delete: string
						}[]
					).map((row) => row.on_delete),
				).toEqual(["SET NULL", "SET NULL"])
			} finally {
				migrated.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("adds database-backed tool result content to an existing non-cascading table", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-tool-content-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createSessionsDb(path)
			original.db.exec(`DROP TABLE tool_result_files; CREATE TABLE tool_result_files (
				id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
				message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL, tool_call_id TEXT NOT NULL,
				path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
				estimated_tokens INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
				deleted_at INTEGER
			)`)
			original.db.close()
			const migrated = createSessionsDb(path)
			try {
				expect(
					(migrated.db.prepare(`PRAGMA table_info(tool_result_files)`).all() as { name: string }[]).map(
						(row) => row.name,
					),
				).toContain("content")
			} finally {
				migrated.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("marks abandoned running chat runs interrupted when reopening a file database", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-abandoned-run-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createSessionsDb(path)
			original.stmts.insertRunRecord.run("abandoned", "Chat", "s1", "running", null, null, 1000, 1000)
			original.stmts.insertRunRecord.run("finished", "Chat", "s1", "done", "ok", null, 1000, 1000)
			original.db.close()

			const reopened = createSessionsDb(path, "user-1")
			try {
				const runs = reopened.stmts.listRunRecords.all(10) as {
					id: string
					status: string
					error: string | null
				}[]
				expect(runs).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							id: "abandoned",
							status: "interrupted",
							error: "Process restarted before this run finished",
						}),
						expect.objectContaining({ id: "finished", status: "done", error: null }),
					]),
				)
				const update = reopened.db
					.prepare(
						`SELECT u.seq
						 FROM sync_updates u
						 JOIN chat_run_records r ON r.rowid = u.id
						 WHERE u.entity = 'runs' AND r.id = ?`,
					)
					.get("abandoned")
				expect(update).toBeTruthy()
			} finally {
				reopened.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("recovers durable assistant content and removes only empty placeholders after restart", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-abandoned-message-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createSessionsDb(path, "user-1")
			original.stmts.insertSession.run("s1", "Chat", 1, 1, null)
			const content = '{"version":2,"parts":[{"type":"text","text":"partial answer"}]}'
			const durableId = Number(
				original.stmts.insertStreamingMessage.run("s1", "assistant", content, 2).lastInsertRowid,
			)
			const emptyId = Number(
				original.stmts.insertStreamingMessage.run("s1", "assistant", '{"version":1,"parts":[]}', 3)
					.lastInsertRowid,
			)
			original.stmts.insertRunRecord.run("abandoned", "Chat", "s1", "running", null, null, 2, 2)
			const syncBeforeRestart = Number(
				(original.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_updates`).get() as { seq: number })
					.seq,
			)
			original.db.close()

			const reopened = createSessionsDb(path, "user-1")
			try {
				expect(reopened.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(durableId)).toMatchObject({
					content,
					state: "final",
				})
				expect(reopened.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(emptyId)).toBeUndefined()
				expect(reopened.stmts.loadMessages.all("s1")).toEqual([
					expect.objectContaining({ id: durableId, content }),
				])
				expect(
					reopened.db
						.prepare(`SELECT 1 FROM sync_updates WHERE entity = 'messages' AND id = ? AND seq > ?`)
						.get(durableId, syncBeforeRestart),
				).toBeTruthy()
				expect(reopened.stmts.getSession.get("s1")).toMatchObject({ updated_at: 1 })
			} finally {
				reopened.db.close()
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("migrates existing mobile notifications to optional per-device delivery", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-mobile-notification-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const legacy = new Database(path)
			legacy.exec(`
				CREATE TABLE mobile_notifications (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					dedupe_key TEXT NOT NULL UNIQUE,
					kind TEXT NOT NULL,
					title TEXT NOT NULL,
					body TEXT NOT NULL,
					destination TEXT NOT NULL,
					entity_id TEXT,
					silent INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					expires_at INTEGER NOT NULL
				);
				INSERT INTO mobile_notifications
				 (dedupe_key, kind, title, body, destination, silent, created_at, expires_at)
				 VALUES ('legacy', 'proactive', 'Clara', 'Still broadcast', 'CHAT', 0, 1, 1000);
			`)
			legacy.close()

			const handle = createSessionsDb(path)
			const row = handle.db.prepare(`SELECT target_device_pubkey FROM mobile_notifications`).get() as {
				target_device_pubkey: string | null
			}
			expect(row.target_device_pubkey).toBeNull()
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("migrates existing phone handoffs to the mandatory confirmation audit schema", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-phone-command-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const legacy = new Database(path)
			legacy.exec(`
				CREATE TABLE phone_device_commands (
					id TEXT PRIMARY KEY,
					device_pubkey TEXT NOT NULL,
					kind TEXT NOT NULL,
					payload_json TEXT NOT NULL,
					status TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					expires_at INTEGER NOT NULL,
					completed_at INTEGER,
					result_json TEXT
				);
				INSERT INTO phone_device_commands
				VALUES ('legacy', 'phone', 'call_prepare', '{}', 'pending_confirmation', 1, 2, NULL, NULL);
			`)
			legacy.close()

			const handle = createSessionsDb(path)
			const row = handle.db.prepare(`SELECT * FROM phone_device_commands WHERE id = 'legacy'`).get() as Record<
				string,
				unknown
			>
			expect(row).toMatchObject({
				requested_by: "clara",
				confirmation_policy: "always",
				completed_by: null,
				automation_run_id: null,
				first_offered_at: null,
				last_offered_at: null,
				acknowledged_at: null,
				delivery_attempts: 0,
			})
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
						 VALUES ('cancelled', 'phone', 'call_prepare', '{}', 'cancelled', 2, 3)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, confirmation_policy, created_at, expires_at)
						 VALUES ('direct-call', 'phone', 'call_place', '{"phone_number":"+306900000000"}',
						         'pending_confirmation', 'biometric', 2, 3)`,
					)
					.run(),
			).not.toThrow()
			expect(
				handle.db
					.prepare(
						`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'phone_device_command_audit'`,
					)
					.get(),
			).toBeDefined()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
						 VALUES ('contact', 'phone', 'contact_create', '{}', 'pending_confirmation', 3, 4)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, confirmation_policy, created_at, expires_at)
						 VALUES ('location', 'phone', 'location_current', '{"precision":"approximate"}',
						         'pending_execution', 'preauthorized', 5, 6)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, confirmation_policy, created_at, expires_at)
						 VALUES ('health', 'phone', 'health_write', '{"record_type":"weight"}',
						         'pending_confirmation', 'biometric', 7, 8)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
							 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
							 VALUES ('alarm', 'phone', 'alarm_set', '{"hour":7,"minutes":30}',
							         'pending_confirmation', 9, 10),
							        ('timer', 'phone', 'timer_start', '{"seconds":300}',
							         'pending_confirmation', 9, 10)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
							 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
							 VALUES ('flashlight', 'phone', 'flashlight_set', '{"enabled":true}',
							         'pending_confirmation', 11, 12),
							        ('volume', 'phone', 'volume_adjust', '{"stream":"media","action":"raise"}',
							         'pending_confirmation', 11, 12),
							        ('media', 'phone', 'media_control', '{"action":"pause"}',
							         'pending_confirmation', 11, 12),
							        ('dnd', 'phone', 'dnd_set', '{"mode":"off"}',
							         'pending_confirmation', 11, 12)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
						 VALUES ('clipboard-read', 'phone', 'clipboard_read', '{}', 'pending_confirmation', 13, 14),
						        ('clipboard-write', 'phone', 'clipboard_write', '{"text":"hello","sensitive":false}',
						         'pending_confirmation', 13, 14)`,
					)
					.run(),
			).not.toThrow()
			expect(() =>
				handle.db
					.prepare(
						`INSERT INTO phone_device_commands
						 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
						 VALUES ('document', 'phone', 'document_open', '{"source":"workspace","path":"notes.txt"}',
						         'pending_confirmation', 15, 16)`,
					)
					.run(),
			).not.toThrow()
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("repairs audit foreign keys rewritten to a temporary command table", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-phone-command-fk-repair-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createSessionsDb(path)
			original.db
				.prepare(
					`INSERT INTO phone_device_commands
					 (id, device_pubkey, kind, payload_json, status, created_at, expires_at)
					 VALUES ('command', 'phone', 'call_prepare', '{}', 'pending_confirmation', 1, 1000)`,
				)
				.run()
			original.db
				.prepare(
					`INSERT INTO phone_device_command_audit
					 (command_id, device_pubkey, event, actor, occurred_at, detail_json)
					 VALUES ('command', 'phone', 'queued', 'test', 1, '{}')`,
				)
				.run()
			original.db
				.prepare(
					`INSERT INTO phone_accessibility_audit
					 (event_id, device_pubkey, command_id, event_type, occurred_at, detail_json)
					 VALUES ('event', 'phone', 'command', 'reviewed', 1, '{}')`,
				)
				.run()
			const commandSchema = original.db
				.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'phone_device_commands'`)
				.pluck()
				.get() as string
			original.db.pragma("foreign_keys = OFF")
			original.db.transaction(() => {
				original.db.exec(`ALTER TABLE phone_device_commands RENAME TO phone_device_commands_legacy`)
				original.db.exec(commandSchema)
				original.db.exec(`INSERT INTO phone_device_commands SELECT * FROM phone_device_commands_legacy`)
				original.db.exec(`DROP TABLE phone_device_commands_legacy`)
			})()
			original.db.close()

			const repaired = createSessionsDb(path)
			for (const table of ["phone_device_command_audit", "phone_accessibility_audit"]) {
				const targets = repaired.db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { table: string }[]
				expect(targets.map((row) => row.table)).toEqual(["phone_device_commands"])
			}
			expect(repaired.db.prepare(`SELECT COUNT(*) FROM phone_device_command_audit`).pluck().get()).toBe(1)
			expect(repaired.db.prepare(`SELECT COUNT(*) FROM phone_accessibility_audit`).pluck().get()).toBe(1)
			expect(
				repaired.db
					.prepare(`SELECT COUNT(*) FROM sqlite_master WHERE sql LIKE '%phone_device_commands_legacy%'`)
					.pluck()
					.get(),
			).toBe(0)
			expect(() =>
				repaired.db
					.prepare(
						`INSERT INTO phone_device_command_audit
						 (command_id, device_pubkey, event, actor, occurred_at, detail_json)
						 VALUES ('command', 'phone', 'offered', 'core:pipe', 2, '{}')`,
					)
					.run(),
			).not.toThrow()
			repaired.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("migrates existing calendar links with their confirmed Android calendar", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-calendar-link-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const legacy = new Database(path)
			legacy.exec(`
				CREATE TABLE phone_calendar_links (
					id TEXT PRIMARY KEY,
					device_pubkey TEXT NOT NULL,
					provider_calendar_id TEXT NOT NULL,
					provider_event_id TEXT,
					entity_type TEXT NOT NULL,
					entity_id INTEGER NOT NULL,
					ownership TEXT NOT NULL,
					state TEXT NOT NULL,
					android_etag TEXT,
					clara_etag TEXT,
					base_json TEXT,
					conflict_json TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				INSERT INTO phone_calendar_links VALUES
				('linked', 'phone', '10', '42', 'event', 1, 'linked', 'active', NULL, NULL, NULL, NULL, 1, 1),
				('creating', 'phone', '20', NULL, 'event', 2, 'linked', 'pending_create', NULL, NULL, NULL, NULL, 1, 1);
			`)
			legacy.close()

			const handle = createSessionsDb(path)
			const rows = handle.db
				.prepare(`SELECT id, android_calendar_id FROM phone_calendar_links ORDER BY id`)
				.all() as { id: string; android_calendar_id: string | null }[]
			expect(rows).toEqual([
				{ id: "creating", android_calendar_id: null },
				{ id: "linked", android_calendar_id: "10" },
			])
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("caches profile handles by sanitized user id", () => {
		expect(getSessionsHandle("User-1")).toBe(getSessionsHandle("user-1"))
		expect(getSessionsHandle(" User-1 ")).toBe(getSessionsHandle("user-1"))
	})
})
