import Database from "better-sqlite3"

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect } from "vitest"

import { getUserStateHandle, createUserStateDb } from "./user-db"

describe("createUserStateDb", () => {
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
				const migrated = createUserStateDb(path)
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

	it("adds database-backed tool result content to an existing non-cascading table", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-tool-content-migration-"))
		const path = join(dir, "sessions.db")
		try {
			const original = createUserStateDb(path)
			original.db.exec(`DROP TABLE tool_result_files; CREATE TABLE tool_result_files (
				id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
				message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL, tool_call_id TEXT NOT NULL,
				path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
				estimated_tokens INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
				deleted_at INTEGER
			)`)
			original.db.close()
			const migrated = createUserStateDb(path)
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

			const handle = createUserStateDb(path)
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

			const handle = createUserStateDb(path)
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
			const original = createUserStateDb(path)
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

			const repaired = createUserStateDb(path)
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

			const handle = createUserStateDb(path)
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
		expect(getUserStateHandle("User-1")).toBe(getUserStateHandle("user-1"))
		expect(getUserStateHandle(" User-1 ")).toBe(getUserStateHandle("user-1"))
	})
})
