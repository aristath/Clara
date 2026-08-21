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
}
