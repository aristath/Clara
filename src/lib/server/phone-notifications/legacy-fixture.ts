import type { Database as DatabaseType } from "better-sqlite3"
/** Legacy schema for migration fixtures only. */
export function ensureLegacyPhoneNotifications(db: DatabaseType) {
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
}
