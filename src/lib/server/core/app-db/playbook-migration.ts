import type { Database } from "better-sqlite3"

/** Rename the former task store in place: IDs, history, foreign keys, and checkpoints survive. */
export function migrateLegacyPlaybookStore(db: Database): void {
	db.transaction(() => {
		for (const [previous, current] of [
			["task_runs", "playbook_runs"],
			["task_run_steps", "playbook_run_steps"],
			["task_run_events", "playbook_run_events"],
		]) {
			const oldExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(previous)
			if (!oldExists) continue
			if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(current))
				throw new Error(`Cannot migrate ${previous}: ${current} already exists`)
			db.exec(`ALTER TABLE ${previous} RENAME TO ${current}`)
		}
		for (const index of [
			"idx_task_runs_status_updated",
			"idx_task_runs_task_updated",
			"idx_task_runs_work_item",
			"idx_task_run_steps_status",
			"idx_task_run_events_run_created",
			"idx_work_queue_task_active",
		])
			db.exec(`DROP INDEX IF EXISTS ${index}`)
		for (const table of ["work_queue", "playbook_runs"]) {
			const columns = new Set(
				(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name),
			)
			for (const [previous, current] of [
				["task_id", "playbook_id"],
				["task_hash", "playbook_hash"],
			]) {
				if (columns.has(previous)) db.exec(`ALTER TABLE ${table} RENAME COLUMN ${previous} TO ${current}`)
			}
		}
	})()
}
