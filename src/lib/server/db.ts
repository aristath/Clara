import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'

const DATA_DIR = join(homedir(), '.assistant')
const DB_PATH = join(DATA_DIR, '.sessions.sqlite')

function buildHandle(db: DatabaseType) {
	db.pragma('journal_mode = WAL')
	db.pragma('foreign_keys = ON')

	db.exec(`
	  CREATE TABLE IF NOT EXISTS sessions (
	    id         TEXT PRIMARY KEY,
	    name       TEXT NOT NULL,
	    created_at INTEGER NOT NULL,
	    updated_at INTEGER NOT NULL,
	    agent_id   TEXT
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS messages (
	    id         INTEGER PRIMARY KEY AUTOINCREMENT,
	    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	    role       TEXT NOT NULL,
	    content    TEXT NOT NULL,
	    created_at INTEGER NOT NULL
	  )
	`)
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

	return {
		insertSession: db.prepare(
			`INSERT INTO sessions (id, name, created_at, updated_at, agent_id) VALUES (?, ?, ?, ?, ?)`
		),
		updateSessionName: db.prepare(`UPDATE sessions SET name = ?, updated_at = ? WHERE id = ?`),
		updateSessionAgent: db.prepare(`UPDATE sessions SET agent_id = ?, updated_at = ? WHERE id = ?`),
		bumpSession: db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`),
		deleteSession: db.prepare(`DELETE FROM sessions WHERE id = ?`),
		listSessions: db.prepare(`
		  SELECT s.*,
		         (SELECT m.content FROM messages m WHERE m.session_id = s.id ORDER BY m.created_at DESC LIMIT 1) AS latest_message
		  FROM sessions s
		  ORDER BY s.updated_at DESC
		`),
		getSession: db.prepare(`SELECT * FROM sessions WHERE id = ?`),
		insertMessage: db.prepare(
			`INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)`
		),
		loadMessages: db.prepare(`SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC`),
		deleteMessages: db.prepare(`DELETE FROM messages WHERE session_id = ?`),
		insertAsset: db.prepare(
			`INSERT INTO assets (id, storage_key, filename, mime_type, size_bytes, sha256, width, height, source, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		),
		getAsset: db.prepare(`SELECT * FROM assets WHERE id = ?`),
	}
}

/**
 * Open a sessions database (file or `:memory:`) and create schema +
 * prepared statements. Use this for tests that need an isolated DB.
 */
export function createSessionsDb(path: string) {
	const db = new Database(path)
	const stmts = buildHandle(db)
	return { db, stmts }
}

export type SessionStmts = ReturnType<typeof buildHandle>

mkdirSync(DATA_DIR, { recursive: true })
const handle = createSessionsDb(DB_PATH)
export const db = handle.db
export const stmts = handle.stmts
