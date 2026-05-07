import type { Database as DatabaseType } from 'better-sqlite3'

export function initializeAppSchema(db: DatabaseType): void {
	db.pragma('journal_mode = WAL')
	db.pragma('foreign_keys = ON')

	db.exec(`
	  CREATE TABLE IF NOT EXISTS app_settings (
	    key        TEXT PRIMARY KEY,
	    value_json TEXT NOT NULL,
	    updated_at INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS scheduled_tasks (
	    id             TEXT PRIMARY KEY,
	    task_id        TEXT NOT NULL,
	    run_as_user_id TEXT NOT NULL,
	    trigger_json   TEXT NOT NULL,
	    policy_json    TEXT NOT NULL,
	    enabled        INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
	    created_at     INTEGER NOT NULL,
	    updated_at     INTEGER NOT NULL
	  )
	`)
	migrateColumn(db, 'scheduled_tasks', 'pipeline_id', 'task_id')
	db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_enabled ON scheduled_tasks(enabled, task_id)`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS scheduled_task_state (
	    schedule_id          TEXT PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
	    status               TEXT NOT NULL CHECK(status IN ('idle', 'queued', 'running', 'backoff', 'disabled')),
	    last_started_at      INTEGER,
	    last_finished_at     INTEGER,
	    last_success_at      INTEGER,
	    next_eligible_at     INTEGER,
	    consecutive_failures INTEGER NOT NULL DEFAULT 0,
	    last_error           TEXT,
	    updated_at           INTEGER NOT NULL
	  )
	`)
	migrateColumn(db, 'scheduled_task_state', 'task_id', 'schedule_id')
	db.exec(`DROP INDEX IF EXISTS idx_task_state_eligible`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_schedule_state_eligible ON scheduled_task_state(status, next_eligible_at)`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS work_queue (
	    id             TEXT PRIMARY KEY,
	    schedule_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
	    task_id        TEXT NOT NULL,
	    run_as_user_id TEXT NOT NULL,
	    title          TEXT,
	    inputs_json    TEXT NOT NULL DEFAULT '{}',
	    dedupe_key     TEXT,
	    priority       INTEGER NOT NULL DEFAULT 0,
	    status         TEXT NOT NULL CHECK(status IN ('queued', 'claimed', 'running', 'done', 'error', 'cancelled')),
	    eligible_at    INTEGER NOT NULL,
	    claimed_at     INTEGER,
	    started_at     INTEGER,
	    finished_at    INTEGER,
	    error          TEXT,
	    created_at     INTEGER NOT NULL,
	    updated_at     INTEGER NOT NULL
	  )
	`)
	migrateColumn(db, 'work_queue', 'task_id', 'schedule_id')
	migrateColumn(db, 'work_queue', 'pipeline_id', 'task_id')
	migrateScheduleIdPrefix(db, 'pipeline:', 'task:')
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_ready ON work_queue(status, eligible_at, priority DESC, created_at ASC)`)
	db.exec(`DROP INDEX IF EXISTS idx_work_queue_task_status`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_schedule_status ON work_queue(schedule_id, status)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_active_dedupe ON work_queue(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'claimed', 'running')`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS task_runs (
	    id                    TEXT PRIMARY KEY,
	    task_id               TEXT NOT NULL,
	    task_hash             TEXT,
	    mode                  TEXT NOT NULL CHECK(mode IN ('manual', 'scheduled', 'queued', 'sub-task')),
	    triggering_user_id    TEXT,
	    run_as_user_id        TEXT NOT NULL,
	    title                 TEXT,
	    status                TEXT NOT NULL CHECK(status IN ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'interrupted')),
	    current_step_id       TEXT,
	    inputs_json           TEXT NOT NULL DEFAULT '{}',
	    output_artifacts_json TEXT NOT NULL DEFAULT '[]',
	    error                 TEXT,
	    work_item_id          TEXT,
	    created_at            INTEGER NOT NULL,
	    started_at            INTEGER,
	    completed_at          INTEGER,
	    updated_at            INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_status_updated ON task_runs(status, updated_at DESC)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_task_updated ON task_runs(task_id, updated_at DESC)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_work_item ON task_runs(work_item_id) WHERE work_item_id IS NOT NULL`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS task_run_steps (
	    run_id                TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
	    step_id               TEXT NOT NULL,
	    step_type             TEXT NOT NULL,
	    status                TEXT NOT NULL CHECK(status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'cancelled', 'interrupted')),
	    input_artifacts_json  TEXT NOT NULL DEFAULT '[]',
	    output_artifacts_json TEXT NOT NULL DEFAULT '[]',
	    timeout_seconds       INTEGER,
	    retry_count           INTEGER NOT NULL DEFAULT 0,
	    requires_llm          INTEGER NOT NULL DEFAULT 0 CHECK(requires_llm IN (0, 1)),
	    waited_for_idle       INTEGER NOT NULL DEFAULT 0 CHECK(waited_for_idle IN (0, 1)),
	    resume_policy         TEXT NOT NULL DEFAULT 'auto' CHECK(resume_policy IN ('auto', 'idempotent', 'non_resumable')),
	    idempotency_key       TEXT,
	    error                 TEXT,
	    started_at            INTEGER,
	    completed_at          INTEGER,
	    updated_at            INTEGER NOT NULL,
	    PRIMARY KEY(run_id, step_id)
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_task_run_steps_status ON task_run_steps(run_id, status)`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS task_run_events (
	    id           INTEGER PRIMARY KEY AUTOINCREMENT,
	    run_id       TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
	    step_id      TEXT,
	    event_type   TEXT NOT NULL,
	    payload_json TEXT NOT NULL,
	    created_at   INTEGER NOT NULL
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_task_run_events_run_created ON task_run_events(run_id, created_at, id)`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS url_cache (
	    url           TEXT PRIMARY KEY,
	    summary       TEXT NOT NULL DEFAULT '',
	    content       TEXT NOT NULL DEFAULT '',
	    created_at    INTEGER NOT NULL,
	    last_accessed INTEGER NOT NULL,
	    in_flight     INTEGER NOT NULL DEFAULT 0 CHECK(in_flight IN (0, 1))
	  )
	`)
	const urlCacheColumns = tableColumns(db, 'url_cache')
	if (!urlCacheColumns.has('in_flight')) {
		db.exec(`ALTER TABLE url_cache ADD COLUMN in_flight INTEGER NOT NULL DEFAULT 0 CHECK(in_flight IN (0, 1))`)
	}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_url_cache_created_at ON url_cache(created_at)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_url_cache_last_accessed ON url_cache(last_accessed)`)
}

function tableColumns(db: DatabaseType, table: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
	return new Set(rows.map((row) => row.name))
}

function migrateColumn(db: DatabaseType, table: string, oldName: string, newName: string): void {
	const columns = tableColumns(db, table)
	if (columns.has(newName) || !columns.has(oldName)) return
	db.exec(`ALTER TABLE ${table} RENAME COLUMN ${oldName} TO ${newName}`)
}

function migrateScheduleIdPrefix(db: DatabaseType, oldPrefix: string, newPrefix: string): void {
	const rows = db.prepare(`SELECT id FROM scheduled_tasks WHERE id LIKE ?`).all(`${oldPrefix}%`) as Array<{ id: string }>
	if (rows.length === 0) return

	const copyParent = db.prepare(`
		INSERT OR IGNORE INTO scheduled_tasks (
			id, task_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at
		)
		SELECT @newId, task_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at
		FROM scheduled_tasks
		WHERE id = @oldId
	`)
	const dropConflictingState = db.prepare(`
		DELETE FROM scheduled_task_state
		WHERE schedule_id = @oldId
		  AND EXISTS (SELECT 1 FROM scheduled_task_state WHERE schedule_id = @newId)
	`)
	const moveState = db.prepare(`
		UPDATE scheduled_task_state
		SET schedule_id = @newId
		WHERE schedule_id = @oldId
	`)
	const moveWork = db.prepare(`
		UPDATE work_queue
		SET schedule_id = @newId
		WHERE schedule_id = @oldId
	`)
	const deleteParent = db.prepare(`DELETE FROM scheduled_tasks WHERE id = @oldId`)

	const tx = db.transaction((ids: string[]) => {
		for (const oldId of ids) {
			const newId = `${newPrefix}${oldId.slice(oldPrefix.length)}`
			copyParent.run({ oldId, newId })
			dropConflictingState.run({ oldId, newId })
			moveState.run({ oldId, newId })
			moveWork.run({ oldId, newId })
			deleteParent.run({ oldId })
		}
	})
	tx(rows.map((row) => row.id))
}
