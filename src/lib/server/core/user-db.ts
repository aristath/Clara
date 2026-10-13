import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { currentUserId, ensureUserDir, sanitizeUserId } from "./users.ts"
import { installSyncAvailableTriggers } from "../sync/change-signal.ts"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants.ts"
import { displayText, messageHasContent, parseStoredContent } from "@clara/shared"
import {
	AUTONOMY_SESSION_META_PATH,
	AUTONOMY_SESSION_META_VALUE,
	WORKER_SESSION_META_VALUE,
} from "../chat/internal-sessions.ts"

interface SessionsHandle {
	db: DatabaseType
	stmts: SessionStmts
}

function storedMessageDisplayText(content: string): string {
	return displayText(parseStoredContent(content))
}

function embeddingTextLength(content: string): number {
	return storedMessageDisplayText(content).replace(/\s+/g, " ").trim().length
}

function storedMessageContentHash(content: string): string {
	return createHash("sha256").update(storedMessageDisplayText(content)).digest("hex")
}

function buildHandle(db: DatabaseType) {
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = OFF")
	db.function("message_has_content", { deterministic: true }, (content: unknown) =>
		typeof content === "string" && messageHasContent(parseStoredContent(content)) ? 1 : 0,
	)
	db.function("message_embedding_text_length", { deterministic: true }, (content: unknown) =>
		typeof content === "string" ? embeddingTextLength(content) : 0,
	)
	db.function("message_content_hash", { deterministic: true }, (content: unknown) =>
		typeof content === "string" ? storedMessageContentHash(content) : "",
	)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS sessions (
	    id         TEXT PRIMARY KEY,
	    name       TEXT NOT NULL,
	    name_source TEXT NOT NULL DEFAULT 'manual',
	    created_at INTEGER NOT NULL,
	    updated_at INTEGER NOT NULL,
	    agent_id   TEXT,
	    archived_at INTEGER,
	    meta       TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta))
	  )
	`)
	const sessionCols = db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]
	if (!sessionCols.some((col) => col.name === "archived_at")) {
		db.exec(`ALTER TABLE sessions ADD COLUMN archived_at INTEGER`)
	}
	if (!sessionCols.some((col) => col.name === "name_source")) {
		db.exec(`ALTER TABLE sessions ADD COLUMN name_source TEXT NOT NULL DEFAULT 'manual'`)
	}
	if (!sessionCols.some((col) => col.name === "meta")) {
		db.exec(`ALTER TABLE sessions ADD COLUMN meta TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(meta))`)
	}
	// Names produced by older Clara releases were placeholders, not user choices.
	// Mark only those recognizable formats for replacement; every other existing
	// title is treated as a manual name and is never overwritten automatically.
	db.exec(`
	  UPDATE sessions
	  SET name_source = 'pending'
	  WHERE name_source = 'manual'
	    AND (
	      lower(trim(name)) IN ('app chat', 'new chat')
	      OR trim(name) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9]'
	    )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS messages (
	    id         INTEGER PRIMARY KEY AUTOINCREMENT,
	    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	    role       TEXT NOT NULL,
	    content    TEXT NOT NULL,
	    kind       TEXT NOT NULL DEFAULT 'raw' CHECK(kind IN ('raw', 'summary')),
	    state      TEXT NOT NULL DEFAULT 'final' CHECK(state IN ('streaming', 'final')),
	    finalized_at INTEGER,
	    embedding_text_length INTEGER,
	    embedding_content_hash TEXT,
	    created_at INTEGER NOT NULL
	  )
	`)
	const messageCols = db.prepare(`PRAGMA table_info(messages)`).all() as { name: string }[]
	if (!messageCols.some((col) => col.name === "kind")) {
		db.exec(`ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'raw' CHECK(kind IN ('raw', 'summary'))`)
	}
	if (!messageCols.some((col) => col.name === "state")) {
		db.exec(
			`ALTER TABLE messages ADD COLUMN state TEXT NOT NULL DEFAULT 'final' CHECK(state IN ('streaming', 'final'))`,
		)
	}
	if (!messageCols.some((col) => col.name === "finalized_at")) {
		db.exec(`ALTER TABLE messages ADD COLUMN finalized_at INTEGER`)
	}
	if (!messageCols.some((col) => col.name === "embedding_text_length")) {
		db.exec(`ALTER TABLE messages ADD COLUMN embedding_text_length INTEGER`)
	}
	if (!messageCols.some((col) => col.name === "embedding_content_hash")) {
		db.exec(`ALTER TABLE messages ADD COLUMN embedding_content_hash TEXT`)
	}
	db.exec(`
	  DROP TRIGGER IF EXISTS messages_embedding_metadata_insert;
	  DROP TRIGGER IF EXISTS messages_embedding_metadata_update;
	  CREATE TRIGGER messages_embedding_metadata_insert
	  AFTER INSERT ON messages
	  WHEN NEW.kind = 'raw' AND NEW.state = 'final'
	  BEGIN
	    UPDATE messages
	    SET embedding_text_length = message_embedding_text_length(NEW.content),
	        embedding_content_hash = message_content_hash(NEW.content)
	    WHERE id = NEW.id;
	  END;
	  CREATE TRIGGER messages_embedding_metadata_update
	  AFTER UPDATE OF content, state ON messages
	  WHEN NEW.kind = 'raw' AND NEW.state = 'final'
	    AND (OLD.content IS NOT NEW.content OR OLD.state IS NOT NEW.state)
	  BEGIN
	    UPDATE messages
	    SET embedding_text_length = message_embedding_text_length(NEW.content),
	        embedding_content_hash = message_content_hash(NEW.content)
	    WHERE id = NEW.id;
	  END;
	  UPDATE messages
	  SET embedding_text_length = message_embedding_text_length(content),
	      embedding_content_hash = message_content_hash(content)
	  WHERE kind = 'raw'
	    AND state = 'final'
	    AND (embedding_text_length IS NULL OR embedding_content_hash IS NULL);
	`)
	db.exec(`
	  CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(
	    session_id UNINDEXED,
	    content,
	    tokenize = 'unicode61'
	  );
	  CREATE TABLE IF NOT EXISTS message_search_meta (
	    schema_version INTEGER PRIMARY KEY,
	    indexed_at INTEGER NOT NULL
	  );
	  CREATE TRIGGER IF NOT EXISTS messages_search_insert
	  AFTER INSERT ON messages
	  WHEN NEW.kind = 'raw' AND NEW.state = 'final'
	  BEGIN
	    INSERT INTO message_search(rowid, session_id, content) VALUES (NEW.id, NEW.session_id, NEW.content);
	  END;
	  CREATE TRIGGER IF NOT EXISTS messages_search_delete
	  AFTER DELETE ON messages
	  BEGIN
	    DELETE FROM message_search WHERE rowid = OLD.id;
	  END;
	  CREATE TRIGGER IF NOT EXISTS messages_search_update
	  AFTER UPDATE OF session_id, content, kind, state ON messages
	  BEGIN
	    DELETE FROM message_search WHERE rowid = OLD.id;
	    INSERT INTO message_search(rowid, session_id, content)
	      SELECT NEW.id, NEW.session_id, NEW.content
	      WHERE NEW.kind = 'raw' AND NEW.state = 'final';
	  END;
	`)
	const searchSchemaVersion = 1
	const searchReady = db
		.prepare(`SELECT 1 FROM message_search_meta WHERE schema_version = ?`)
		.get(searchSchemaVersion)
	if (!searchReady) {
		db.transaction(() => {
			db.exec(`DELETE FROM message_search`)
			db.exec(
				`INSERT INTO message_search(rowid, session_id, content)
				 SELECT id, session_id, content FROM messages WHERE kind = 'raw' AND state = 'final'`,
			)
			db.prepare(`INSERT INTO message_search_meta (schema_version, indexed_at) VALUES (?, ?)`).run(
				searchSchemaVersion,
				Date.now(),
			)
		})()
	}
	// Speeds up loadMessages and the listSessions latest_message subquery.
	db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at)`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_messages_embedding_eligibility
		 ON messages(kind, state, embedding_text_length)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS message_summaries (
	    summary_message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
	    mode               TEXT NOT NULL CHECK(mode IN ('semantic', 'single_sentence', 'reference_only')),
	    hierarchy_level    INTEGER NOT NULL DEFAULT 0 CHECK(hierarchy_level >= 0),
	    model              TEXT,
	    prompt_version     INTEGER NOT NULL DEFAULT 1,
	    source_digest      TEXT NOT NULL,
	    estimated_tokens   INTEGER NOT NULL CHECK(estimated_tokens >= 0),
	    created_at         INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS summary_sources (
	    summary_message_id INTEGER NOT NULL REFERENCES message_summaries(summary_message_id) ON DELETE CASCADE,
	    source_message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	    ordinal            INTEGER NOT NULL CHECK(ordinal >= 0),
	    PRIMARY KEY(summary_message_id, source_message_id),
	    UNIQUE(summary_message_id, ordinal),
	    CHECK(summary_message_id <> source_message_id)
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_summary_sources_source ON summary_sources(source_message_id)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS summary_raw_sources (
	    summary_message_id INTEGER NOT NULL REFERENCES message_summaries(summary_message_id) ON DELETE CASCADE,
	    raw_message_id     INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	    ordinal            INTEGER NOT NULL CHECK(ordinal >= 0),
	    PRIMARY KEY(summary_message_id, raw_message_id),
	    UNIQUE(summary_message_id, ordinal)
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_summary_raw_sources_raw ON summary_raw_sources(raw_message_id)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS context_snapshots (
	    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
	    session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	    high_water_message_id INTEGER NOT NULL,
	    supersedes_snapshot_id INTEGER REFERENCES context_snapshots(id) ON DELETE SET NULL,
	    created_at            INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_context_snapshots_session ON context_snapshots(session_id, id DESC)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS context_snapshot_items (
	    snapshot_id INTEGER NOT NULL REFERENCES context_snapshots(id) ON DELETE CASCADE,
	    ordinal     INTEGER NOT NULL CHECK(ordinal >= 0),
	    message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
	    PRIMARY KEY(snapshot_id, ordinal),
	    UNIQUE(snapshot_id, message_id)
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS session_context_state (
	    session_id        TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
	    active_snapshot_id INTEGER REFERENCES context_snapshots(id) ON DELETE SET NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS tool_result_files (
	    id               TEXT PRIMARY KEY,
	    session_id       TEXT REFERENCES sessions(id) ON DELETE SET NULL,
	    message_id       INTEGER REFERENCES messages(id) ON DELETE SET NULL,
	    tool_call_id     TEXT NOT NULL,
	    path             TEXT NOT NULL UNIQUE,
	    sha256           TEXT NOT NULL,
	    size_bytes       INTEGER NOT NULL CHECK(size_bytes >= 0),
	    estimated_tokens INTEGER NOT NULL CHECK(estimated_tokens >= 0),
	    created_at       INTEGER NOT NULL,
	    expires_at       INTEGER NOT NULL,
	    deleted_at       INTEGER,
	    content          TEXT
	  )
	`)
	const toolResultForeignKeys = db.prepare(`PRAGMA foreign_key_list(tool_result_files)`).all() as {
		on_delete: string
	}[]
	if (toolResultForeignKeys.some((foreignKey) => foreignKey.on_delete !== "SET NULL")) {
		db.transaction(() => {
			db.exec(`ALTER TABLE tool_result_files RENAME TO tool_result_files_legacy`)
			db.exec(`
			  CREATE TABLE tool_result_files (
			    id               TEXT PRIMARY KEY,
			    session_id       TEXT REFERENCES sessions(id) ON DELETE SET NULL,
			    message_id       INTEGER REFERENCES messages(id) ON DELETE SET NULL,
			    tool_call_id     TEXT NOT NULL,
			    path             TEXT NOT NULL UNIQUE,
			    sha256           TEXT NOT NULL,
			    size_bytes       INTEGER NOT NULL CHECK(size_bytes >= 0),
			    estimated_tokens INTEGER NOT NULL CHECK(estimated_tokens >= 0),
			    created_at       INTEGER NOT NULL,
			    expires_at       INTEGER NOT NULL,
			    deleted_at       INTEGER,
			    content          TEXT
			  )
			`)
			db.exec(`INSERT INTO tool_result_files
			 (id, session_id, message_id, tool_call_id, path, sha256, size_bytes, estimated_tokens, created_at, expires_at, deleted_at)
			 SELECT id, session_id, message_id, tool_call_id, path, sha256, size_bytes, estimated_tokens, created_at, expires_at, deleted_at
			 FROM tool_result_files_legacy`)
			db.exec(`DROP TABLE tool_result_files_legacy`)
		})()
	}
	const toolResultColumns = db.prepare(`PRAGMA table_info(tool_result_files)`).all() as { name: string }[]
	if (!toolResultColumns.some((column) => column.name === "content")) {
		db.exec(`ALTER TABLE tool_result_files ADD COLUMN content TEXT`)
	}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_result_files_expiry ON tool_result_files(expires_at, deleted_at)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS assets (
	    id          TEXT PRIMARY KEY,
	    storage_key TEXT NOT NULL,
	    filename    TEXT NOT NULL,
	    mime_type   TEXT NOT NULL,
	    size_bytes  INTEGER NOT NULL,
	    sha256      TEXT NOT NULL,
	    width       INTEGER,
	    height      INTEGER,
	    source      TEXT,
	    created_at  INTEGER NOT NULL
	  )
	`)
	const assetColumns = db.prepare("PRAGMA table_info(assets)").all() as { name: string }[]
	if (!assetColumns.some((column) => column.name === "provenance"))
		db.exec("ALTER TABLE assets ADD COLUMN provenance TEXT CHECK(provenance IS NULL OR json_valid(provenance))")
	if (!assetColumns.some((column) => column.name === "description"))
		db.exec("ALTER TABLE assets ADD COLUMN description TEXT NOT NULL DEFAULT ''")
	if (!assetColumns.some((column) => column.name === "people"))
		db.exec(
			"ALTER TABLE assets ADD COLUMN people TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(people) AND json_type(people) = 'array')",
		)
	if (!assetColumns.some((column) => column.name === "tags"))
		db.exec(
			"ALTER TABLE assets ADD COLUMN tags TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags) AND json_type(tags) = 'array')",
		)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS reactions (
	    message_id  INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
	    type        TEXT NOT NULL CHECK(type IN ('heart', 'thumbs_up', 'thumbs_down')),
	    created_at  INTEGER NOT NULL,
	    processed   INTEGER NOT NULL DEFAULT 0
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS message_embeddings (
	    message_id   INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
	    model        TEXT NOT NULL,
	    dim          INTEGER NOT NULL,
	    embedding    BLOB NOT NULL,
	    content_hash TEXT NOT NULL,
	    created_at   INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_message_embeddings_model ON message_embeddings(model)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS chat_memory_reviews (
	    session_id          TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
	    reviewed_through_id INTEGER NOT NULL DEFAULT 0,
	    reviewed_at         INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS chat_run_records (
	    id         TEXT PRIMARY KEY,
	    title      TEXT NOT NULL,
	    ref_id     TEXT,
	    status     TEXT NOT NULL CHECK(status IN ('running', 'done', 'error', 'cancelled', 'interrupted')),
	    summary    TEXT,
	    error      TEXT,
	    created_at INTEGER NOT NULL,
	    updated_at INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS chat_message_queue (
	    id INTEGER PRIMARY KEY AUTOINCREMENT,
	    request_id TEXT NOT NULL UNIQUE,
	    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	    content TEXT NOT NULL CHECK(json_valid(content)),
	    options TEXT NOT NULL CHECK(json_valid(options)),
	    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'done', 'failed')),
	    message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
	    run_id TEXT,
	    error TEXT,
	    created_at INTEGER NOT NULL
	  );
	  CREATE INDEX IF NOT EXISTS idx_chat_message_queue_session ON chat_message_queue(session_id, id);
	`)

	db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_run_records_updated ON chat_run_records(updated_at DESC)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS mobile_notifications (
	    id          INTEGER PRIMARY KEY AUTOINCREMENT,
	    dedupe_key  TEXT NOT NULL UNIQUE,
	    kind        TEXT NOT NULL CHECK(kind IN ('chat', 'proactive', 'problem')),
	    title       TEXT NOT NULL,
	    body        TEXT NOT NULL,
	    destination TEXT NOT NULL,
	    entity_id   TEXT,
	    target_device_pubkey TEXT,
	    silent      INTEGER NOT NULL DEFAULT 0 CHECK(silent IN (0, 1)),
	    created_at  INTEGER NOT NULL,
	    expires_at  INTEGER NOT NULL
	  )
	`)
	const mobileNotificationCols = db.prepare(`PRAGMA table_info(mobile_notifications)`).all() as { name: string }[]
	if (!mobileNotificationCols.some((col) => col.name === "target_device_pubkey")) {
		db.exec(`ALTER TABLE mobile_notifications ADD COLUMN target_device_pubkey TEXT`)
	}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_mobile_notifications_expiry ON mobile_notifications(expires_at)`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_mobile_notifications_target ON mobile_notifications(target_device_pubkey, expires_at)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS mobile_notification_receipts (
	    notification_id INTEGER NOT NULL REFERENCES mobile_notifications(id) ON DELETE CASCADE,
	    device_pubkey   TEXT NOT NULL,
	    delivered_at    INTEGER NOT NULL,
	    PRIMARY KEY(notification_id, device_pubkey)
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_mobile_notification_receipts_device ON mobile_notification_receipts(device_pubkey)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_notifications (
	    record_key    TEXT PRIMARY KEY,
	    id            TEXT NOT NULL,
	    device_pubkey TEXT NOT NULL,
	    package_name  TEXT NOT NULL,
	    app_name      TEXT NOT NULL,
	    channel_id    TEXT,
	    category      TEXT,
	    active        INTEGER NOT NULL CHECK(active IN (0, 1)),
	    posted_at     INTEGER NOT NULL,
	    updated_at    INTEGER NOT NULL,
	    removed_at    INTEGER,
	    removal_reason INTEGER,
	    searchable_text TEXT NOT NULL,
	    payload_json  TEXT NOT NULL,
	    UNIQUE(device_pubkey, id)
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_notifications_device_updated ON phone_notifications(device_pubkey, updated_at DESC)`,
	)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_notifications_package_updated ON phone_notifications(package_name, updated_at DESC)`,
	)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_notifications_active_updated ON phone_notifications(active, updated_at DESC)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_notification_preferences (
	    device_pubkey TEXT PRIMARY KEY,
	    retention_days INTEGER NOT NULL CHECK(retention_days BETWEEN 1 AND 3650),
	    updated_at INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_notification_events (
	    event_id      INTEGER PRIMARY KEY AUTOINCREMENT,
	    record_key    TEXT NOT NULL REFERENCES phone_notifications(record_key) ON DELETE CASCADE,
	    event_type    TEXT NOT NULL CHECK(event_type IN ('posted', 'updated', 'ranking', 'removed')),
	    occurred_at   INTEGER NOT NULL,
	    payload_json  TEXT NOT NULL
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_notification_events_record ON phone_notification_events(record_key, occurred_at, event_id)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_notification_commands (
	    id              TEXT PRIMARY KEY,
	    record_key      TEXT NOT NULL REFERENCES phone_notifications(record_key) ON DELETE CASCADE,
	    device_pubkey   TEXT NOT NULL,
	    notification_id TEXT NOT NULL,
	    action_type     TEXT NOT NULL CHECK(action_type IN ('open', 'dismiss', 'snooze', 'invoke')),
	    action_id       TEXT,
	    input_text      TEXT,
	    snooze_ms       INTEGER,
	    status          TEXT NOT NULL CHECK(status IN ('pending_confirmation', 'executed', 'denied', 'expired', 'failed')),
	    requested_by    TEXT NOT NULL DEFAULT 'clara',
	    confirmation_policy TEXT NOT NULL DEFAULT 'always',
	    completed_by    TEXT,
	    created_at      INTEGER NOT NULL,
	    expires_at      INTEGER NOT NULL,
	    completed_at    INTEGER,
	    result_json     TEXT
	  )
	`)
	const phoneNotificationCommandCols = db.prepare(`PRAGMA table_info(phone_notification_commands)`).all() as {
		name: string
	}[]
	if (!phoneNotificationCommandCols.some((col) => col.name === "requested_by")) {
		db.exec(`ALTER TABLE phone_notification_commands ADD COLUMN requested_by TEXT NOT NULL DEFAULT 'clara'`)
	}
	if (!phoneNotificationCommandCols.some((col) => col.name === "confirmation_policy")) {
		db.exec(`ALTER TABLE phone_notification_commands ADD COLUMN confirmation_policy TEXT NOT NULL DEFAULT 'always'`)
	}
	if (!phoneNotificationCommandCols.some((col) => col.name === "completed_by")) {
		db.exec(`ALTER TABLE phone_notification_commands ADD COLUMN completed_by TEXT`)
	}
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_notification_commands_device_status ON phone_notification_commands(device_pubkey, status, created_at)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_device_commands (
	    id            TEXT PRIMARY KEY,
	    device_pubkey TEXT NOT NULL,
		    kind          TEXT NOT NULL CHECK(kind IN ('message_compose', 'call_prepare', 'call_place', 'contact_create', 'contact_edit', 'contact_delete', 'location_current', 'navigation_prepare', 'alarm_set', 'timer_start', 'flashlight_set', 'volume_adjust', 'media_control', 'dnd_set', 'app_open', 'settings_open', 'link_open', 'email_compose', 'contact_open', 'document_open', 'clipboard_read', 'clipboard_write', 'health_write', 'accessibility_workflow')),
	    payload_json  TEXT NOT NULL,
	    status        TEXT NOT NULL CHECK(status IN ('pending_confirmation', 'pending_execution', 'executed', 'denied', 'expired', 'failed', 'cancelled')),
	    requested_by  TEXT NOT NULL DEFAULT 'clara',
	    confirmation_policy TEXT NOT NULL DEFAULT 'always',
	    completed_by  TEXT,
	    automation_run_id TEXT,
	    first_offered_at INTEGER,
	    last_offered_at INTEGER,
	    acknowledged_at INTEGER,
	    delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK(delivery_attempts >= 0),
	    created_at    INTEGER NOT NULL,
	    expires_at    INTEGER NOT NULL,
	    completed_at  INTEGER,
	    result_json   TEXT
	  )
	`)
	const phoneDeviceCommandCols = db.prepare(`PRAGMA table_info(phone_device_commands)`).all() as {
		name: string
	}[]
	if (!phoneDeviceCommandCols.some((col) => col.name === "requested_by")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN requested_by TEXT NOT NULL DEFAULT 'clara'`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "confirmation_policy")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN confirmation_policy TEXT NOT NULL DEFAULT 'always'`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "completed_by")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN completed_by TEXT`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "automation_run_id")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN automation_run_id TEXT`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "first_offered_at")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN first_offered_at INTEGER`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "last_offered_at")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN last_offered_at INTEGER`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "acknowledged_at")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN acknowledged_at INTEGER`)
	}
	if (!phoneDeviceCommandCols.some((col) => col.name === "delivery_attempts")) {
		db.exec(`ALTER TABLE phone_device_commands ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0`)
	}
	const phoneDeviceCommandSchema = db
		.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'phone_device_commands'`)
		.pluck()
		.get() as string
	if (
		!phoneDeviceCommandSchema.includes("'location_current'") ||
		!phoneDeviceCommandSchema.includes("'call_place'") ||
		!phoneDeviceCommandSchema.includes("'pending_execution'") ||
		!phoneDeviceCommandSchema.includes("'accessibility_workflow'") ||
		!phoneDeviceCommandSchema.includes("'health_write'") ||
		!phoneDeviceCommandSchema.includes("'alarm_set'") ||
		!phoneDeviceCommandSchema.includes("'timer_start'") ||
		!phoneDeviceCommandSchema.includes("'flashlight_set'") ||
		!phoneDeviceCommandSchema.includes("'volume_adjust'") ||
		!phoneDeviceCommandSchema.includes("'media_control'") ||
		!phoneDeviceCommandSchema.includes("'dnd_set'") ||
		!phoneDeviceCommandSchema.includes("'app_open'") ||
		!phoneDeviceCommandSchema.includes("'settings_open'") ||
		!phoneDeviceCommandSchema.includes("'link_open'") ||
		!phoneDeviceCommandSchema.includes("'email_compose'") ||
		!phoneDeviceCommandSchema.includes("'contact_open'") ||
		!phoneDeviceCommandSchema.includes("'document_open'") ||
		!phoneDeviceCommandSchema.includes("'clipboard_read'") ||
		!phoneDeviceCommandSchema.includes("'clipboard_write'") ||
		!phoneDeviceCommandSchema.includes("'contact_delete'") ||
		!phoneDeviceCommandSchema.includes("'cancelled'")
	) {
		db.transaction(() => {
			db.exec(`ALTER TABLE phone_device_commands RENAME TO phone_device_commands_legacy`)
			db.exec(`
				CREATE TABLE phone_device_commands (
				  id            TEXT PRIMARY KEY,
				  device_pubkey TEXT NOT NULL,
					  kind          TEXT NOT NULL CHECK(kind IN ('message_compose', 'call_prepare', 'call_place', 'contact_create', 'contact_edit', 'contact_delete', 'location_current', 'navigation_prepare', 'alarm_set', 'timer_start', 'flashlight_set', 'volume_adjust', 'media_control', 'dnd_set', 'app_open', 'settings_open', 'link_open', 'email_compose', 'contact_open', 'document_open', 'clipboard_read', 'clipboard_write', 'health_write', 'accessibility_workflow')),
				  payload_json  TEXT NOT NULL,
				  status        TEXT NOT NULL CHECK(status IN ('pending_confirmation', 'pending_execution', 'executed', 'denied', 'expired', 'failed', 'cancelled')),
				  requested_by  TEXT NOT NULL DEFAULT 'clara',
				  confirmation_policy TEXT NOT NULL DEFAULT 'always',
				  completed_by  TEXT,
				  automation_run_id TEXT,
				  first_offered_at INTEGER,
				  last_offered_at INTEGER,
				  acknowledged_at INTEGER,
				  delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK(delivery_attempts >= 0),
				  created_at    INTEGER NOT NULL,
				  expires_at    INTEGER NOT NULL,
				  completed_at  INTEGER,
				  result_json   TEXT
				)
			`)
			db.exec(`
				INSERT INTO phone_device_commands
				(id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy, completed_by,
				 automation_run_id, first_offered_at, last_offered_at, acknowledged_at, delivery_attempts,
				 created_at, expires_at, completed_at, result_json)
				SELECT id, device_pubkey, kind, payload_json, status, requested_by, confirmation_policy, completed_by,
				       automation_run_id, first_offered_at, last_offered_at, acknowledged_at, delivery_attempts,
				       created_at, expires_at, completed_at, result_json
				FROM phone_device_commands_legacy
			`)
			db.exec(`DROP TABLE phone_device_commands_legacy`)
		})()
	}
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_device_commands_device_status ON phone_device_commands(device_pubkey, status, created_at)`,
	)
	db.exec(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_phone_device_commands_automation_run
		 ON phone_device_commands(automation_run_id) WHERE automation_run_id IS NOT NULL`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_device_command_audit (
	    id            INTEGER PRIMARY KEY AUTOINCREMENT,
	    command_id    TEXT NOT NULL REFERENCES phone_device_commands(id) ON DELETE CASCADE,
	    device_pubkey TEXT NOT NULL,
	    event         TEXT NOT NULL CHECK(event IN ('queued', 'offered', 'acknowledged', 'executed', 'denied', 'expired', 'failed', 'cancelled')),
	    actor         TEXT NOT NULL,
	    occurred_at   INTEGER NOT NULL,
	    detail_json   TEXT NOT NULL CHECK(json_valid(detail_json))
	  );
	  CREATE INDEX IF NOT EXISTS idx_phone_device_command_audit_command
	    ON phone_device_command_audit(command_id, occurred_at, id);
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_accessibility_audit (
	    event_id      TEXT PRIMARY KEY,
	    device_pubkey TEXT NOT NULL,
	    command_id    TEXT NOT NULL REFERENCES phone_device_commands(id) ON DELETE CASCADE,
	    step_id       TEXT,
	    event_type    TEXT NOT NULL CHECK(event_type IN ('reviewed', 'confirmed', 'started', 'observed', 'step_started', 'step_succeeded', 'blocked', 'failed', 'stopped', 'completed')),
	    package_name  TEXT,
	    occurred_at   INTEGER NOT NULL,
	    detail_json   TEXT NOT NULL
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_accessibility_audit_command ON phone_accessibility_audit(command_id, occurred_at, event_id)`,
	)
	repairPhoneDeviceCommandAuditForeignKeys(db)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_calendars (
	    device_pubkey       TEXT NOT NULL,
	    provider_calendar_id TEXT NOT NULL,
	    account_name        TEXT,
	    account_type        TEXT,
	    owner_account       TEXT,
	    display_name        TEXT NOT NULL,
	    color               INTEGER,
	    access_level        INTEGER NOT NULL,
	    is_primary          INTEGER NOT NULL DEFAULT 0 CHECK(is_primary IN (0, 1)),
	    time_zone           TEXT,
	    writable            INTEGER NOT NULL DEFAULT 0 CHECK(writable IN (0, 1)),
	    selected            INTEGER NOT NULL DEFAULT 0 CHECK(selected IN (0, 1)),
	    available           INTEGER NOT NULL DEFAULT 1 CHECK(available IN (0, 1)),
	    updated_at          INTEGER NOT NULL,
	    PRIMARY KEY (device_pubkey, provider_calendar_id)
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_calendar_links (
	    id                   TEXT PRIMARY KEY,
	    device_pubkey        TEXT NOT NULL,
	    provider_calendar_id TEXT NOT NULL,
	    android_calendar_id  TEXT,
	    provider_event_id    TEXT,
	    entity_type          TEXT NOT NULL CHECK(entity_type IN ('event', 'todo')),
	    entity_id            INTEGER NOT NULL,
	    ownership            TEXT NOT NULL CHECK(ownership IN ('device_only', 'linked')),
	    state                TEXT NOT NULL CHECK(state IN ('active', 'pending_create', 'pending_update', 'pending_delete', 'conflict')),
	    android_etag         TEXT,
	    clara_etag           TEXT,
	    base_json            TEXT,
	    conflict_json        TEXT,
	    created_at           INTEGER NOT NULL,
	    updated_at           INTEGER NOT NULL,
	    FOREIGN KEY (device_pubkey, provider_calendar_id)
	      REFERENCES phone_calendars(device_pubkey, provider_calendar_id),
	    UNIQUE (device_pubkey, provider_event_id),
	    UNIQUE (device_pubkey, entity_type, entity_id)
	  )
	`)
	const phoneCalendarLinkCols = db.prepare(`PRAGMA table_info(phone_calendar_links)`).all() as { name: string }[]
	if (!phoneCalendarLinkCols.some((col) => col.name === "android_calendar_id")) {
		db.exec(`ALTER TABLE phone_calendar_links ADD COLUMN android_calendar_id TEXT`)
		db.exec(
			`UPDATE phone_calendar_links SET android_calendar_id = provider_calendar_id WHERE provider_event_id IS NOT NULL`,
		)
	}
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_calendar_links_device_state ON phone_calendar_links(device_pubkey, state, updated_at)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_contact_preferences (
	    device_pubkey  TEXT PRIMARY KEY,
	    enabled        INTEGER NOT NULL CHECK(enabled IN (0, 1)),
	    collection_mode TEXT NOT NULL CHECK(collection_mode IN ('all', 'selected')),
	    fields_json    TEXT NOT NULL,
	    updated_at     INTEGER NOT NULL,
	    last_scan_at   INTEGER
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_contact_scans (
	    device_pubkey TEXT NOT NULL,
	    scan_id       TEXT NOT NULL,
	    status        TEXT NOT NULL CHECK(status IN ('active', 'abandoned', 'complete')),
	    started_at    INTEGER NOT NULL,
	    completed_at  INTEGER,
	    PRIMARY KEY(device_pubkey, scan_id)
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_contact_scans_device_status ON phone_contact_scans(device_pubkey, status, started_at)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_contact_scan_batches (
	    device_pubkey TEXT NOT NULL,
	    scan_id       TEXT NOT NULL,
	    batch_index   INTEGER NOT NULL,
	    digest        TEXT NOT NULL,
	    contact_count INTEGER NOT NULL,
	    received_at   INTEGER NOT NULL,
	    PRIMARY KEY(device_pubkey, scan_id, batch_index)
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_contact_stage (
	    device_pubkey   TEXT NOT NULL,
	    scan_id         TEXT NOT NULL,
	    contact_id      TEXT NOT NULL,
	    display_name    TEXT NOT NULL,
	    searchable_text TEXT NOT NULL,
	    payload_json    TEXT NOT NULL,
	    source_updated_at INTEGER NOT NULL,
	    observed_at     INTEGER NOT NULL,
	    PRIMARY KEY(device_pubkey, scan_id, contact_id)
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_contacts (
	    record_key      TEXT PRIMARY KEY,
	    contact_id      TEXT NOT NULL,
	    device_pubkey   TEXT NOT NULL,
	    display_name    TEXT NOT NULL,
	    searchable_text TEXT NOT NULL,
	    payload_json    TEXT NOT NULL,
	    source_updated_at INTEGER NOT NULL,
	    observed_at     INTEGER NOT NULL,
	    published_at    INTEGER NOT NULL,
	    UNIQUE(device_pubkey, contact_id)
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_phone_contacts_device_name ON phone_contacts(device_pubkey, display_name)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_people (
	    id           TEXT PRIMARY KEY,
	    display_name TEXT NOT NULL,
	    relationship TEXT,
	    aliases_json TEXT NOT NULL,
	    notes        TEXT,
	    created_at   INTEGER NOT NULL,
	    updated_at   INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_phone_people_name ON phone_people(display_name COLLATE NOCASE)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_contact_person_links (
	    record_key TEXT PRIMARY KEY REFERENCES phone_contacts(record_key) ON DELETE CASCADE,
	    person_id  TEXT NOT NULL REFERENCES phone_people(id) ON DELETE CASCADE,
	    linked_by  TEXT NOT NULL,
	    linked_at  INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_context_preferences (
	    device_pubkey           TEXT PRIMARY KEY,
	    location_mode           TEXT NOT NULL CHECK(location_mode IN ('off', 'on_demand', 'background')),
	    precision               TEXT NOT NULL CHECK(precision IN ('approximate', 'precise')),
	    activity_enabled        INTEGER NOT NULL CHECK(activity_enabled IN (0, 1)),
	    device_state_enabled    INTEGER NOT NULL CHECK(device_state_enabled IN (0, 1)),
	    bluetooth_enabled       INTEGER NOT NULL CHECK(bluetooth_enabled IN (0, 1)),
	    bluetooth_devices_json  TEXT NOT NULL DEFAULT '[]',
	    retention_days          INTEGER NOT NULL CHECK(retention_days BETWEEN 1 AND 365),
	    sample_interval_minutes INTEGER NOT NULL CHECK(sample_interval_minutes IN (15, 30, 60, 180, 360)),
	    updated_at              INTEGER NOT NULL
	  )
	`)
	const phoneContextPreferenceCols = db.prepare(`PRAGMA table_info(phone_context_preferences)`).all() as {
		name: string
	}[]
	if (!phoneContextPreferenceCols.some((col) => col.name === "bluetooth_devices_json")) {
		db.exec(`ALTER TABLE phone_context_preferences ADD COLUMN bluetooth_devices_json TEXT NOT NULL DEFAULT '[]'`)
	}
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_places (
	    record_key    TEXT PRIMARY KEY,
	    id            TEXT NOT NULL,
	    device_pubkey TEXT NOT NULL,
	    name          TEXT NOT NULL,
	    latitude      REAL NOT NULL,
	    longitude     REAL NOT NULL,
	    radius_meters REAL NOT NULL,
	    enabled       INTEGER NOT NULL CHECK(enabled IN (0, 1)),
	    created_at    INTEGER NOT NULL,
	    updated_at    INTEGER NOT NULL,
	    UNIQUE(device_pubkey, id)
	  )
	`)
	db.exec(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_phone_places_device_name ON phone_places(device_pubkey, name COLLATE NOCASE)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_context_observations (
	    record_key    TEXT PRIMARY KEY,
	    id            TEXT NOT NULL,
	    device_pubkey TEXT NOT NULL,
	    schema_version INTEGER NOT NULL,
	    kind          TEXT NOT NULL CHECK(kind IN ('location', 'geofence', 'activity', 'device_state')),
	    observed_at   INTEGER NOT NULL,
	    received_at   INTEGER NOT NULL,
	    source        TEXT NOT NULL,
	    provenance    TEXT NOT NULL,
	    sensitivity   TEXT NOT NULL,
	    payload_json  TEXT NOT NULL,
	    UNIQUE(device_pubkey, id)
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_context_device_kind_time ON phone_context_observations(device_pubkey, kind, observed_at DESC)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_health_preferences (
	    device_pubkey  TEXT PRIMARY KEY,
	    enabled        INTEGER NOT NULL CHECK(enabled IN (0, 1)),
	    read_types_json TEXT NOT NULL,
	    write_types_json TEXT NOT NULL,
	    history_days   INTEGER NOT NULL CHECK(history_days IN (7, 30, 90, 365, 3650)),
	    background_read INTEGER NOT NULL CHECK(background_read IN (0, 1)),
	    retention_days INTEGER NOT NULL CHECK(retention_days BETWEEN 1 AND 3650),
	    updated_at     INTEGER NOT NULL,
	    last_sync_at   INTEGER
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_health_records (
	    record_key            TEXT PRIMARY KEY,
	    record_id             TEXT NOT NULL,
	    device_pubkey         TEXT NOT NULL,
	    record_type           TEXT NOT NULL,
	    data_origin           TEXT NOT NULL,
	    client_record_id      TEXT,
	    client_record_version INTEGER NOT NULL,
	    recording_method      INTEGER NOT NULL,
	    start_time            INTEGER NOT NULL,
	    end_time              INTEGER NOT NULL,
	    last_modified_at      INTEGER NOT NULL,
	    observed_at           INTEGER NOT NULL,
	    received_at           INTEGER NOT NULL,
	    source_is_clara       INTEGER NOT NULL CHECK(source_is_clara IN (0, 1)),
	    payload_json          TEXT NOT NULL,
	    UNIQUE(device_pubkey, record_type, record_id)
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_health_device_type_time ON phone_health_records(device_pubkey, record_type, end_time DESC)`,
	)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_phone_health_origin_time ON phone_health_records(data_origin, end_time DESC)`,
	)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS phone_health_batches (
	    device_pubkey TEXT NOT NULL,
	    batch_id      TEXT NOT NULL,
	    digest        TEXT NOT NULL,
	    change_count  INTEGER NOT NULL,
	    received_at   INTEGER NOT NULL,
	    result_json   TEXT NOT NULL,
	    PRIMARY KEY(device_pubkey, batch_id)
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_phone_contact_person_links_person ON phone_contact_person_links(person_id)`)
	// Pipe sync (SPEC §6): append-only delete tombstones, recorded by trigger so
	// every delete path (direct, cascade, compaction) is covered without touching
	// the chat code. `seq` is the tombstone cursor (the log delta's `del`).
	db.exec(`
	  CREATE TABLE IF NOT EXISTS sync_deletes (
	    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
	    entity     TEXT NOT NULL,
	    id         INTEGER NOT NULL,
	    created_at INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_deletes_entity_seq ON sync_deletes(entity, seq)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS sync_updates (
	    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
	    entity     TEXT NOT NULL,
	    id         INTEGER NOT NULL,
	    created_at INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_updates_entity_seq ON sync_updates(entity, seq)`)
	db.exec(`
	  CREATE TRIGGER IF NOT EXISTS trg_sync_deletes_messages AFTER DELETE ON messages
	  BEGIN
	    INSERT INTO sync_deletes (entity, id, created_at)
	    VALUES ('messages', old.id, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
	  END
	`)
	db.exec(`
	  DROP TRIGGER IF EXISTS trg_sync_updates_messages;
	  CREATE TRIGGER trg_sync_updates_messages AFTER UPDATE OF content, state ON messages
	  WHEN new.kind = 'raw' AND new.state = 'final'
	    AND (old.content IS NOT new.content OR old.state IS NOT new.state)
	  BEGIN
	    INSERT INTO sync_updates (entity, id, created_at)
	    VALUES ('messages', new.id, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
	  END
	`)
	db.exec(`
	  CREATE TRIGGER IF NOT EXISTS trg_sync_deletes_runs AFTER DELETE ON chat_run_records
	  BEGIN
	    INSERT INTO sync_deletes (entity, id, created_at)
	    VALUES ('runs', old.rowid, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
	  END
	`)
	const runUpdateTriggerInstalled =
		db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_sync_updates_runs'`).get() !==
		undefined
	const createRunUpdateTrigger = `
	  CREATE TRIGGER IF NOT EXISTS trg_sync_updates_runs
	  AFTER UPDATE OF title, ref_id, status, summary, error, updated_at ON chat_run_records
	  WHEN old.title IS NOT new.title
	    OR old.ref_id IS NOT new.ref_id
	    OR old.status IS NOT new.status
	    OR old.summary IS NOT new.summary
	    OR old.error IS NOT new.error
	    OR old.updated_at IS NOT new.updated_at
	  BEGIN
	    INSERT INTO sync_updates (entity, id, created_at)
	    VALUES ('runs', new.rowid, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
	  END
	`
	if (runUpdateTriggerInstalled) {
		db.exec(createRunUpdateTrigger)
	} else {
		// Existing installations may already have terminal run rows that phones
		// cached while the original schema only synchronized inserts. Publish one
		// revision for every current row exactly once when this trigger is installed.
		// The DDL and backfill share a transaction so a crash cannot commit only half.
		db.transaction(() => {
			db.exec(createRunUpdateTrigger)
			db.exec(`
			  INSERT INTO sync_updates (entity, id, created_at)
			  SELECT 'runs', rowid, CAST(strftime('%s', 'now') AS INTEGER) * 1000
			  FROM chat_run_records
			`)
		})()
	}
	// Pipe write idempotency (SPEC §7): accepted idem keys with the original ack,
	// 24h retention, pruned on access.
	db.exec(`
	  CREATE TABLE IF NOT EXISTS write_keys (
	    idem_key   TEXT PRIMARY KEY,
	    created_at INTEGER NOT NULL,
	    ack_json   TEXT NOT NULL
	  )
	`)
	db.pragma("foreign_keys = ON")

	return {
		insertSession: db.prepare(
			`INSERT INTO sessions (id, name, created_at, updated_at, agent_id) VALUES (?, ?, ?, ?, ?)`,
		),
		updateSessionName: db.prepare(`UPDATE sessions SET name = ?, updated_at = ? WHERE id = ?`),
		updateSessionManualName: db.prepare(
			`UPDATE sessions SET name = ?, name_source = 'manual', updated_at = ? WHERE id = ?`,
		),
		markSessionNamePending: db.prepare(`UPDATE sessions SET name_source = 'pending' WHERE id = ?`),
		setSessionFallbackName: db.prepare(
			`UPDATE sessions SET name = ?, name_source = 'fallback' WHERE id = ? AND name_source = 'pending'`,
		),
		setSessionGeneratedName: db.prepare(
			`UPDATE sessions SET name = ?, name_source = 'generated' WHERE id = ? AND name_source IN ('pending', 'fallback')`,
		),
		updateSessionAgent: db.prepare(`UPDATE sessions SET agent_id = ?, updated_at = ? WHERE id = ?`),
		updateSessionArchive: db.prepare(`UPDATE sessions SET archived_at = ?, updated_at = ? WHERE id = ?`),
		updateSessionMeta: db.prepare(`UPDATE sessions SET meta = ?, updated_at = ? WHERE id = ?`),
		touchSessionPrivacy: db.prepare(`UPDATE sessions SET meta = meta WHERE id = ?`),
		bumpSession: db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`),
		deleteSession: db.prepare(`DELETE FROM sessions WHERE id = ?`),
		listSessions: db.prepare(`
		  SELECT s.*,
		         (SELECT m.content FROM messages m
		          WHERE m.session_id = s.id AND m.kind = 'raw' AND message_has_content(m.content) = 1
		          ORDER BY m.id DESC LIMIT 1) AS latest_message
		  FROM sessions s
		  WHERE s.archived_at IS NULL
		    AND s.id <> '${SYSTEM_NOTIFICATIONS_SESSION_ID}'
		    AND COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
		  ORDER BY s.updated_at DESC
		`),
		listArchivedSessions: db.prepare(`
		  SELECT s.*,
		         (SELECT m.content FROM messages m
		          WHERE m.session_id = s.id AND m.kind = 'raw' AND message_has_content(m.content) = 1
		          ORDER BY m.id DESC LIMIT 1) AS latest_message
		  FROM sessions s
		  WHERE s.archived_at IS NOT NULL
		    AND s.id <> '${SYSTEM_NOTIFICATIONS_SESSION_ID}'
		    AND COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
		  ORDER BY s.updated_at DESC
		`),
		getSession: db.prepare(`SELECT * FROM sessions WHERE id = ?`),
		getActiveSessionByName: db.prepare(`
		  SELECT * FROM sessions
		  WHERE name = ? AND archived_at IS NULL
		  ORDER BY updated_at DESC
		  LIMIT 1
		`),
		insertMessage: db.prepare(`INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)`),
		insertStreamingMessage: db.prepare(
			`INSERT INTO messages (session_id, role, content, state, created_at) VALUES (?, ?, ?, 'streaming', ?)`,
		),
		finalizeMessage: db.prepare(`UPDATE messages SET state = 'final', finalized_at = ? WHERE id = ?`),
		updateMessageContent: db.prepare(`UPDATE messages SET content = ? WHERE id = ?`),
		getMessage: db.prepare(`SELECT id FROM messages WHERE id = ?`),
		deleteMessage: db.prepare(`DELETE FROM messages WHERE id = ?`),
		loadMessages: db.prepare(
			`SELECT * FROM messages
			 WHERE session_id = ? AND kind = 'raw' AND message_has_content(content) = 1 ORDER BY id ASC`,
		),
		loadAllMessages: db.prepare(`SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC`),
		loadStreamingMessages: db.prepare(
			`SELECT id, session_id, content FROM messages WHERE kind = 'raw' AND state = 'streaming' ORDER BY id`,
		),
		getLatestMessageActivity: db.prepare(`
		  SELECT MAX(m.created_at) AS latest
		  FROM messages m
		  JOIN sessions s ON s.id = m.session_id
		  WHERE m.session_id <> '${SYSTEM_NOTIFICATIONS_SESSION_ID}'
		    AND COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
		`),
		deleteMessages: db.prepare(`DELETE FROM messages WHERE session_id = ?`),
		upsertMessageEmbedding: db.prepare(`
		  INSERT INTO message_embeddings (message_id, model, dim, embedding, content_hash, created_at)
		  VALUES (?, ?, ?, ?, ?, ?)
		  ON CONFLICT(message_id) DO UPDATE SET
		    model = excluded.model,
		    dim = excluded.dim,
		    embedding = excluded.embedding,
		    content_hash = excluded.content_hash,
		    created_at = excluded.created_at
		`),
		listRecentMessagesForEmbedding: db.prepare(`
		  SELECT m.id, m.session_id, m.role, m.content, m.created_at,
			         s.name AS session_name,
			         m.embedding_content_hash AS message_hash,
			         e.content_hash AS embedding_hash,
			         e.model AS model,
			         e.dim AS dim
			  FROM messages m
		  JOIN sessions s ON s.id = m.session_id
		  LEFT JOIN message_embeddings e ON e.message_id = m.id
		  WHERE m.created_at < ?
		    AND m.kind = 'raw'
		    AND m.state = 'final'
		    AND COALESCE(json_extract(s.meta, '$.privacy.private'), 0) != 1
		  ORDER BY m.id DESC
		  LIMIT ?
		`),
		listMessagesForEmbeddingPage: db.prepare(`
		  SELECT m.id, m.session_id, m.role, m.content, m.created_at,
		         s.name AS session_name,
		         m.embedding_content_hash AS message_hash,
		         e.content_hash AS embedding_hash,
		         e.model AS model,
		         e.dim AS dim
		  FROM messages m
		  JOIN sessions s ON s.id = m.session_id
		  LEFT JOIN message_embeddings e ON e.message_id = m.id
		  WHERE m.created_at < ?
		    AND m.id < ?
		    AND m.kind = 'raw'
		    AND m.state = 'final'
		    AND COALESCE(json_extract(s.meta, '$.privacy.private'), 0) != 1
		  ORDER BY m.id DESC
		  LIMIT ?
		`),
		listSearchableMessageEmbeddings: db.prepare(`
		  SELECT m.id, m.session_id, m.role, m.content, m.created_at,
		         s.name AS session_name,
		         m.embedding_content_hash AS message_hash,
		         e.model, e.dim, e.embedding, e.content_hash
		  FROM message_embeddings e
		  JOIN messages m ON m.id = e.message_id
		  JOIN sessions s ON s.id = m.session_id
		  WHERE m.kind = 'raw'
		    AND m.state = 'final'
		    AND COALESCE(json_extract(s.meta, '$.privacy.private'), 0) != 1
		  ORDER BY m.id DESC
		  LIMIT ?
		`),
		searchRawMessagesLexically: db.prepare(`
		  SELECT m.id, m.session_id, m.role, m.content, m.created_at,
		         s.name AS session_name,
		         bm25(message_search) AS lexical_rank
		  FROM message_search
		  JOIN messages m ON m.id = message_search.rowid
		  JOIN sessions s ON s.id = m.session_id
		  WHERE message_search MATCH ?
		    AND COALESCE(json_extract(s.meta, '$.privacy.private'), 0) != 1
		  ORDER BY lexical_rank ASC, m.id DESC
		  LIMIT ?
		`),
		listMessageContextWindow: db.prepare(`
		  SELECT id, session_id, role, content, created_at
		  FROM messages
		  WHERE session_id = ? AND id BETWEEN ? AND ? AND kind = 'raw' AND state = 'final'
		  ORDER BY id ASC
		`),
		listMemoryReviewSessions: db.prepare(`
		  SELECT s.id, s.name,
		         COALESCE(r.reviewed_through_id, 0) AS reviewed_through_id,
		         MIN(m.id) AS first_unreviewed_id,
		         MAX(m.id) AS latest_unreviewed_id,
		         COUNT(m.id) AS unreviewed_count
		  FROM sessions s
		  JOIN messages m ON m.session_id = s.id
		  LEFT JOIN chat_memory_reviews r ON r.session_id = s.id
		  WHERE m.id > COALESCE(r.reviewed_through_id, 0)
		    AND s.id <> '${SYSTEM_NOTIFICATIONS_SESSION_ID}'
		    AND m.created_at < ?
		    AND m.content <> ''
		    AND m.kind = 'raw'
		    AND m.state = 'final'
		    AND COALESCE(json_extract(s.meta, '$.privacy.private'), 0) != 1
		    AND COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
		  GROUP BY s.id
		  HAVING unreviewed_count > 0
		  ORDER BY first_unreviewed_id ASC
		  LIMIT ?
		`),
		listMessagesForMemoryReview: db.prepare(`
		  SELECT id, session_id, role, content, created_at
		  FROM messages
		  WHERE session_id = ?
		    AND id > ?
		    AND created_at < ?
		    AND content <> ''
		    AND kind = 'raw'
		    AND state = 'final'
		  ORDER BY id ASC
		  LIMIT ?
		`),
		upsertMemoryReviewCursor: db.prepare(`
		  INSERT INTO chat_memory_reviews (session_id, reviewed_through_id, reviewed_at)
		  VALUES (?, ?, ?)
		  ON CONFLICT(session_id) DO UPDATE SET
		    reviewed_through_id = MAX(chat_memory_reviews.reviewed_through_id, excluded.reviewed_through_id),
		    reviewed_at = excluded.reviewed_at
		`),
		insertAsset: db.prepare(
			`INSERT INTO assets (id, storage_key, filename, mime_type, size_bytes, sha256, width, height, source, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		),
		getAsset: db.prepare(`SELECT * FROM assets WHERE id = ?`),
		upsertReaction: db.prepare(
			`INSERT INTO reactions (message_id, type, created_at, processed)
			 VALUES (?, ?, ?, 0)
			 ON CONFLICT(message_id) DO UPDATE SET type = excluded.type, created_at = excluded.created_at, processed = 0`,
		),
		deleteReaction: db.prepare(`DELETE FROM reactions WHERE message_id = ?`),
		getReaction: db.prepare(`SELECT * FROM reactions WHERE message_id = ?`),
		getSessionReactions: db.prepare(`
		  SELECT r.message_id, r.type FROM reactions r
		  JOIN messages m ON m.id = r.message_id
		  WHERE m.session_id = ?
		`),
		insertRunRecord: db.prepare(
			`INSERT INTO chat_run_records (id, title, ref_id, status, summary, error, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		),
		updateRunRecord: db.prepare(
			`UPDATE chat_run_records SET status = ?, summary = ?, error = ?, updated_at = ? WHERE id = ?`,
		),
		listRunRecords: db.prepare(`
		  SELECT r.* FROM chat_run_records r
		  LEFT JOIN sessions s ON s.id = r.ref_id
		  WHERE s.id IS NULL
		     OR COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
		  ORDER BY r.updated_at DESC
		  LIMIT ?
		`),
		getRunRecord: db.prepare(`
		  SELECT r.* FROM chat_run_records r
		  LEFT JOIN sessions s ON s.id = r.ref_id
		  WHERE r.id = ?
		    AND (s.id IS NULL
		      OR COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}'))
		`),
		markRunningRunsInterrupted: db.prepare(`
		  UPDATE chat_run_records
		  SET status = 'interrupted', error = COALESCE(error, 'Process restarted before this run finished'), updated_at = ?
		  WHERE status = 'running'
		`),
		listAssets: db.prepare(`
		  SELECT * FROM assets
		  ORDER BY created_at DESC
		  LIMIT ?
		`),
	}
}

/**
 * SQLite rewrites child foreign keys when a referenced table is renamed. An
 * older command-kind migration rebuilt phone_device_commands by renaming it to
 * phone_device_commands_legacy, which left both audit tables permanently
 * pointing at the temporary name. Rebuild only affected child tables and keep
 * every audit row.
 */
function repairPhoneDeviceCommandAuditForeignKeys(db: DatabaseType): void {
	const staleTarget = (table: string): boolean =>
		(db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { table: string }[]).some(
			(reference) => reference.table !== "phone_device_commands",
		)
	const repairCommandAudit = staleTarget("phone_device_command_audit")
	const repairAccessibilityAudit = staleTarget("phone_accessibility_audit")
	if (!repairCommandAudit && !repairAccessibilityAudit) return

	db.transaction(() => {
		if (repairCommandAudit) {
			db.exec(`
				ALTER TABLE phone_device_command_audit RENAME TO phone_device_command_audit_legacy_fk;
				CREATE TABLE phone_device_command_audit (
				  id            INTEGER PRIMARY KEY AUTOINCREMENT,
				  command_id    TEXT NOT NULL REFERENCES phone_device_commands(id) ON DELETE CASCADE,
				  device_pubkey TEXT NOT NULL,
				  event         TEXT NOT NULL CHECK(event IN ('queued', 'offered', 'acknowledged', 'executed', 'denied', 'expired', 'failed', 'cancelled')),
				  actor         TEXT NOT NULL,
				  occurred_at   INTEGER NOT NULL,
				  detail_json   TEXT NOT NULL CHECK(json_valid(detail_json))
				);
				INSERT INTO phone_device_command_audit
				 (id, command_id, device_pubkey, event, actor, occurred_at, detail_json)
				SELECT id, command_id, device_pubkey, event, actor, occurred_at, detail_json
				FROM phone_device_command_audit_legacy_fk;
				DROP TABLE phone_device_command_audit_legacy_fk;
				CREATE INDEX idx_phone_device_command_audit_command
				 ON phone_device_command_audit(command_id, occurred_at, id);
			`)
		}
		if (repairAccessibilityAudit) {
			db.exec(`
				ALTER TABLE phone_accessibility_audit RENAME TO phone_accessibility_audit_legacy_fk;
				CREATE TABLE phone_accessibility_audit (
				  event_id      TEXT PRIMARY KEY,
				  device_pubkey TEXT NOT NULL,
				  command_id    TEXT NOT NULL REFERENCES phone_device_commands(id) ON DELETE CASCADE,
				  step_id       TEXT,
				  event_type    TEXT NOT NULL CHECK(event_type IN ('reviewed', 'confirmed', 'started', 'observed', 'step_started', 'step_succeeded', 'blocked', 'failed', 'stopped', 'completed')),
				  package_name  TEXT,
				  occurred_at   INTEGER NOT NULL,
				  detail_json   TEXT NOT NULL
				);
				INSERT INTO phone_accessibility_audit
				 (event_id, device_pubkey, command_id, step_id, event_type, package_name, occurred_at, detail_json)
				SELECT event_id, device_pubkey, command_id, step_id, event_type, package_name, occurred_at, detail_json
				FROM phone_accessibility_audit_legacy_fk;
				DROP TABLE phone_accessibility_audit_legacy_fk;
				CREATE INDEX idx_phone_accessibility_audit_command
				 ON phone_accessibility_audit(command_id, occurred_at, event_id);
			`)
		}
	})()
}

/**
 * Open a sessions database (file or `:memory:`) and create schema +
 * prepared statements. Use this for tests that need an isolated DB.
 */
export function createSessionsDb(path: string, syncUserId?: string) {
	const db = new Database(path)
	const stmts = buildHandle(db)
	const openedAt = Date.now()
	if (syncUserId) {
		installSyncAvailableTriggers(db, () => syncUserId, [
			{ table: "sessions", entity: "sessions" },
			{ table: "messages", entity: "messages", operations: ["INSERT", "DELETE"] },
			{ table: "chat_run_records", entity: "runs" },
			{ table: "assets", entity: "assets" },
			{ table: "mobile_notifications", entity: "notifications" },
			{ table: "mobile_notification_receipts", entity: "notifications" },
			{ table: "phone_notification_commands", entity: "phoneCommands" },
			{ table: "phone_device_commands", entity: "deviceCommands" },
			{ table: "phone_calendars", entity: "deviceCalendars" },
			{ table: "phone_calendar_links", entity: "calendarLinks" },
			{ table: "phone_context_preferences", entity: "contextPreferences" },
			{ table: "phone_places", entity: "contextPlaces" },
			{ table: "automation_rules", entity: "automationRules" },
			{ table: "automation_runs", entity: "automationRuns" },
			{ table: "automation_local_grants", entity: "automationRules" },
		])
	}
	if (path !== ":memory:") {
		db.transaction(() => {
			const openMessages = stmts.loadStreamingMessages.all() as {
				id: number
				session_id: string
				content: string
			}[]
			for (const message of openMessages) {
				if (messageHasContent(parseStoredContent(message.content))) {
					stmts.finalizeMessage.run(openedAt, message.id)
				} else {
					stmts.deleteMessage.run(message.id)
				}
			}
			stmts.markRunningRunsInterrupted.run(openedAt)
		})()
	}
	return { db, stmts }
}

export type SessionStmts = ReturnType<typeof buildHandle>

const handles = new Map<string, SessionsHandle>()

export function getSessionsHandle(userId = currentUserId()): SessionsHandle {
	const cleanUserId = sanitizeUserId(userId)
	const existing = handles.get(cleanUserId)
	if (existing) return existing
	const dataDir = ensureUserDir(cleanUserId)
	mkdirSync(dataDir, { recursive: true })
	const handle = createSessionsDb(join(dataDir, ".sessions.sqlite"), cleanUserId)
	handles.set(cleanUserId, handle)
	return handle
}

export const db = new Proxy({} as DatabaseType, {
	get(_target, prop) {
		const handle = getSessionsHandle().db
		const value: unknown = Reflect.get(handle, prop, handle)
		if (typeof value === "function") return (value as (...args: unknown[]) => unknown).bind(handle)
		return value
	},
})

export const stmts = new Proxy({} as SessionStmts, {
	get(_target, prop) {
		const handle = getSessionsHandle().stmts
		return Reflect.get(handle, prop, handle) as unknown
	},
})
