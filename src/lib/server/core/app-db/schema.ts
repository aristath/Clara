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
	    run_mode       TEXT NOT NULL DEFAULT 'balanced' CHECK(run_mode IN ('fast', 'balanced', 'deep')),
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
	const workQueueColumns = tableColumns(db, 'work_queue')
	if (!workQueueColumns.has('run_mode')) {
		db.exec(`ALTER TABLE work_queue ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'balanced' CHECK(run_mode IN ('fast', 'balanced', 'deep'))`)
	}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_ready ON work_queue(status, eligible_at, priority DESC, created_at ASC)`)
	db.exec(`DROP INDEX IF EXISTS idx_work_queue_task_status`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_schedule_status ON work_queue(schedule_id, status)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_task_active ON work_queue(task_id, status, created_at)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_active_dedupe ON work_queue(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'claimed', 'running')`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS task_runs (
	    id                    TEXT PRIMARY KEY,
	    task_id               TEXT NOT NULL,
	    task_hash             TEXT,
	    mode                  TEXT NOT NULL CHECK(mode IN ('manual', 'scheduled', 'queued')),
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
	ensureColumn(db, 'task_runs', 'task_hash', 'TEXT')
	ensureColumn(db, 'task_runs', 'work_item_id', 'TEXT')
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
	ensureColumn(db, 'task_run_steps', 'timeout_seconds', 'INTEGER')
	ensureColumn(db, 'task_run_steps', 'retry_count', 'INTEGER NOT NULL DEFAULT 0')
	ensureColumn(db, 'task_run_steps', 'requires_llm', 'INTEGER NOT NULL DEFAULT 0 CHECK(requires_llm IN (0, 1))')
	ensureColumn(db, 'task_run_steps', 'waited_for_idle', 'INTEGER NOT NULL DEFAULT 0 CHECK(waited_for_idle IN (0, 1))')
	ensureColumn(db, 'task_run_steps', 'resume_policy', `TEXT NOT NULL DEFAULT 'auto' CHECK(resume_policy IN ('auto', 'idempotent', 'non_resumable'))`)
	ensureColumn(db, 'task_run_steps', 'idempotency_key', 'TEXT')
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

	normalizeWorkingMemoriesTable(db)
	db.exec(`DROP INDEX IF EXISTS idx_proactive_actions_due`)
	db.exec(`DROP INDEX IF EXISTS idx_proactive_actions_memory`)
	db.exec(`DROP TABLE IF EXISTS proactive_actions`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_working_memories_user_event ON working_memories(user_id, status, event_at)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_working_memories_due ON working_memories(status, event_at, notified_at)`)
}

function normalizeWorkingMemoriesTable(db: DatabaseType): void {
	if (!tableExists(db, 'working_memories')) {
		createWorkingMemoriesTable(db, 'working_memories')
		return
	}

	const columns = tableColumns(db, 'working_memories')
	if (isCanonicalWorkingMemoriesTable(columns)) return

	const eventAt = columns.has('event_at') ? 'event_at' : 'NULL'
	const notifiedAt = columns.has('notified_at') ? 'notified_at' : 'NULL'
	db.exec(`DROP TABLE IF EXISTS working_memories_next`)
	createWorkingMemoriesTable(db, 'working_memories_next')
	db.exec(`
	  INSERT INTO working_memories_next (
	    memory_id, user_id, status, event_at, notified_at, created_at, updated_at
	  )
	  SELECT
	    memory_id,
	    user_id,
	    CASE WHEN status = 'active' THEN 'active' ELSE 'resolved' END,
	    ${eventAt},
	    ${notifiedAt},
	    created_at,
	    updated_at
	  FROM working_memories
	  WHERE ${eventAt} IS NOT NULL
	`)
	db.exec(`DROP TABLE working_memories`)
	db.exec(`ALTER TABLE working_memories_next RENAME TO working_memories`)
}

function createWorkingMemoriesTable(db: DatabaseType, name: string): void {
	db.exec(`
	  CREATE TABLE ${name} (
	    memory_id    TEXT PRIMARY KEY,
	    user_id      TEXT NOT NULL,
	    status       TEXT NOT NULL CHECK(status IN ('active', 'resolved')),
	    event_at     INTEGER NOT NULL,
	    notified_at  INTEGER,
	    created_at   INTEGER NOT NULL,
	    updated_at   INTEGER NOT NULL
	  )
	`)
}

function isCanonicalWorkingMemoriesTable(columns: Set<string>): boolean {
	const expected = ['memory_id', 'user_id', 'status', 'event_at', 'notified_at', 'created_at', 'updated_at']
	return columns.size === expected.length && expected.every((column) => columns.has(column))
}

function tableColumns(db: DatabaseType, table: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
	return new Set(rows.map((row) => row.name))
}

function tableExists(db: DatabaseType, table: string): boolean {
	const row = db.prepare(`
	  SELECT 1 AS present
	  FROM sqlite_master
	  WHERE type = 'table' AND name = ?
	`).get(table) as { present: number } | undefined
	return row?.present === 1
}

function ensureColumn(db: DatabaseType, table: string, column: string, definition: string): void {
	if (tableColumns(db, table).has(column)) return
	db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}
