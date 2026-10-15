import type { Database as DatabaseType } from "better-sqlite3"
/** Offline migration fixtures only; never initialized by runtime. */
export function ensureLegacyPhoneContacts(db: DatabaseType) {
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

	db.exec(`CREATE INDEX IF NOT EXISTS idx_phone_contact_person_links_person ON phone_contact_person_links(person_id)`)
}
