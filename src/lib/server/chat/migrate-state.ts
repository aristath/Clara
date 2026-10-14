import { dirname, join } from "node:path"
import { migrateChatRuntimeRecords } from "./migrate-runtime-records.ts"
import Database from "better-sqlite3"
import { existsSync, linkSync, rmSync, chmodSync } from "node:fs"
import { randomUUID } from "node:crypto"

export const LEGACY_CHAT_TABLES = new Set([
	"sessions",
	"messages",
	"message_search",
	"message_search_meta",
	"message_summaries",
	"summary_sources",
	"summary_raw_sources",
	"context_snapshots",
	"context_snapshot_items",
	"session_context_state",
	"message_embeddings",
	"reactions",
	"chat_memory_reviews",
	"chat_run_records",
	"chat_run_events",
	"chat_message_queue",
	"sync_updates",
	"sync_deletes",
	"tool_result_files",
	"tool_context_checkpoints",
	"tool_context_consumption",
	"tool_context_job_consumption",
])
/** Copy unrelated per-user state. The archived source is only ever opened read-only. */
export async function migrateUserStateDatabase(source: string, destination: string): Promise<void> {
	if (existsSync(destination)) return
	const temporary = `${destination}.${randomUUID()}.tmp`
	const original = new Database(source, { readonly: true, fileMustExist: true })
	try {
		await original.backup(temporary)
		chmodSync(temporary, 0o600)
	} finally {
		original.close()
	}
	const copy = new Database(temporary)
	try {
		migrateChatRuntimeRecords(copy, join(dirname(destination), "chats"), dirname(dirname(dirname(source))))
		copy.pragma("foreign_keys = OFF")
		copy.transaction(() => {
			const triggers = copy
				.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger'")
				.all() as { name: string; tbl_name: string; sql: string }[]
			for (const trigger of triggers)
				if (
					LEGACY_CHAT_TABLES.has(trigger.tbl_name) ||
					/\b(messages|sessions|chat_run_records)\b/.test(trigger.sql)
				)
					copy.exec(`DROP TRIGGER ${quote(trigger.name)}`)
			for (const name of LEGACY_CHAT_TABLES) copy.exec(`DROP TABLE IF EXISTS ${quote(name)}`)
			// FTS virtual tables remove their own shadow tables.
		})()
		copy.pragma("wal_checkpoint(TRUNCATE)")
		copy.pragma("journal_mode = DELETE")
		copy.exec("VACUUM")
		copy.close()
		linkSync(temporary, destination)
		rmSync(temporary)
	} catch (error) {
		if (copy.open) copy.close()
		rmSync(temporary, { force: true })
		throw error
	}
}
function quote(value: string): string {
	return `"${value.replaceAll('"', '""')}"`
}
