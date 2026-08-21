import type { Database as DatabaseType } from "better-sqlite3"

export function initializeAppSchema(db: DatabaseType): void {
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = ON")

	db.exec(`
	  CREATE TABLE IF NOT EXISTS app_settings (
	    key        TEXT PRIMARY KEY,
	    value_json TEXT NOT NULL,
	    updated_at INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS identity (
	    key        TEXT NOT NULL,
	    version    INTEGER NOT NULL,
	    content    TEXT NOT NULL,
	    updated_at INTEGER NOT NULL,
	    PRIMARY KEY(key, version)
	  )
	`)
	// Pipe paired-device registry (M3): N devices, each bound to a user via PIN
	// at pairing. `token` is the loopback credential for core calls; `pubkey`
	// is the device's Ed25519 identity (what the phone presents at auth).
	db.exec(`
	  CREATE TABLE IF NOT EXISTS paired_devices (
	    id            INTEGER PRIMARY KEY AUTOINCREMENT,
	    pubkey        TEXT NOT NULL UNIQUE,
	    label         TEXT NOT NULL,
	    user          TEXT NOT NULL,
	    token         TEXT NOT NULL,
	    fcm_token     TEXT,
	    last_endpoint TEXT,
	    created_at    INTEGER NOT NULL,
	    last_seen     INTEGER,
	    revoked       INTEGER NOT NULL DEFAULT 0
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_paired_devices_user ON paired_devices(user)`)
}
