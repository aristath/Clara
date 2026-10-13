import { recoverFileChats } from "../chat/recovery.ts"
import { chatStore } from "../chat/file-store.ts"
import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { join } from "node:path"
import { existsSync, mkdirSync } from "node:fs"
import { currentUserId, ensureUserDir, sanitizeUserId } from "./users.ts"
import { installSyncAvailableTriggers } from "../sync/change-signal.ts"

interface UserStateHandle {
	db: DatabaseType
	stmts: UserStateStmts
}

function buildHandle(db: DatabaseType) {
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = OFF")
	db.exec(`
	  CREATE TABLE IF NOT EXISTS tool_result_files (
	    id               TEXT PRIMARY KEY,
	    session_id       TEXT,
	    message_id       INTEGER,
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
			    session_id       TEXT,
			    message_id       INTEGER,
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
		insertAsset: db.prepare(
			`INSERT INTO assets (id, storage_key, filename, mime_type, size_bytes, sha256, width, height, source, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		),
		getAsset: db.prepare(`SELECT * FROM assets WHERE id = ?`),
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
export function createUserStateDb(path: string, syncUserId?: string) {
	const db = new Database(path)
	const stmts = buildHandle(db)
	if (syncUserId) {
		installSyncAvailableTriggers(db, () => syncUserId, [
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
	return { db, stmts }
}

export type UserStateStmts = ReturnType<typeof buildHandle>

const handles = new Map<string, UserStateHandle>()

export function getUserStateHandle(userId = currentUserId()): UserStateHandle {
	const cleanUserId = sanitizeUserId(userId)
	const existing = handles.get(cleanUserId)
	if (existing) return existing
	const dataDir = ensureUserDir(cleanUserId)
	mkdirSync(dataDir, { recursive: true })
	const statePath = join(dataDir, ".state.sqlite")
	if (!existsSync(statePath) && existsSync(join(dataDir, ".sessions.sqlite")))
		throw new Error(
			`Chat migration is required for ${cleanUserId}; run scripts/migrate-chats.mjs before starting Core`,
		)
	const handle = createUserStateDb(statePath, cleanUserId)
	handles.set(cleanUserId, handle)
	try {
		recoverFileChats(chatStore(cleanUserId))
	} catch (error) {
		handles.delete(cleanUserId)
		handle.db.close()
		throw error
	}
	return handle
}

export const db = new Proxy({} as DatabaseType, {
	get(_target, prop) {
		const handle = getUserStateHandle().db
		const value: unknown = Reflect.get(handle, prop, handle)
		if (typeof value === "function") return (value as (...args: unknown[]) => unknown).bind(handle)
		return value
	},
})

export const stmts = new Proxy({} as UserStateStmts, {
	get(_target, prop) {
		const handle = getUserStateHandle().stmts
		return Reflect.get(handle, prop, handle) as unknown
	},
})
