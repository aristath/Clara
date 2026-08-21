import type { Database as DatabaseType } from "better-sqlite3"

export function prepareAppStatements(db: DatabaseType) {
	return {
		setAppSetting: db.prepare(`
		  INSERT INTO app_settings (key, value_json, updated_at)
		  VALUES (?, ?, ?)
		  ON CONFLICT(key) DO UPDATE SET
		    value_json = excluded.value_json,
		    updated_at = excluded.updated_at
		`),
		getAppSetting: db.prepare(`SELECT value_json FROM app_settings WHERE key = ?`),
		getIdentityContent: db.prepare(`
		  SELECT content FROM identity WHERE key = ?
		  ORDER BY version DESC LIMIT 1
		`),
		listIdentityVersions: db.prepare(`
		  SELECT version, content, updated_at AS updatedAt
		  FROM identity WHERE key = ?
		  ORDER BY version DESC
		`),
		getIdentityVersionContent: db.prepare(`
		  SELECT content FROM identity WHERE key = ? AND version = ?
		`),
		insertIdentityVersion: db.prepare(`
		  INSERT INTO identity (key, version, content, updated_at)
		  VALUES (@key, (SELECT COALESCE(MAX(version), 0) + 1 FROM identity WHERE key = @key), @content, @updatedAt)
		`),
	}
}

export type AppStatements = ReturnType<typeof prepareAppStatements>
