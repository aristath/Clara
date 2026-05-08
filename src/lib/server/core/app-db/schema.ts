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
	migrateLegacyScheduledTasks(db)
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
	migrateLegacyScheduledTaskState(db)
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
	migrateLegacyWorkQueue(db)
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

	retireLegacyPipelineSchedules(db)
}

function tableColumns(db: DatabaseType, table: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
	return new Set(rows.map((row) => row.name))
}

function migrateLegacyScheduledTasks(db: DatabaseType): void {
	const columns = tableColumns(db, 'scheduled_tasks')
	if (columns.has('pipeline_id') && !columns.has('task_id')) {
		db.exec(`ALTER TABLE scheduled_tasks RENAME COLUMN pipeline_id TO task_id`)
	}
}

function migrateLegacyScheduledTaskState(db: DatabaseType): void {
	const columns = tableColumns(db, 'scheduled_task_state')
	if (columns.has('task_id') && !columns.has('schedule_id')) {
		db.exec(`ALTER TABLE scheduled_task_state RENAME COLUMN task_id TO schedule_id`)
	}
}

function migrateLegacyWorkQueue(db: DatabaseType): void {
	const columns = tableColumns(db, 'work_queue')
	if (!columns.has('pipeline_id') || columns.has('schedule_id')) return

	const now = Math.floor(Date.now() / 1000)
	const legacySchedules = db.prepare(`
	  SELECT DISTINCT task_id AS schedule_id, pipeline_id AS task_id, run_as_user_id
	  FROM work_queue
	  WHERE task_id IS NOT NULL
	    AND task_id <> ''
	    AND pipeline_id IS NOT NULL
	    AND pipeline_id <> ''
	`).all() as Array<{ schedule_id: string; task_id: string; run_as_user_id: string }>
	const insertSchedule = db.prepare(`
	  INSERT OR IGNORE INTO scheduled_tasks (
	    id, task_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at
	  ) VALUES (
	    @scheduleId, @taskId, @runAsUserId, @triggerJson, @policyJson, 0, @now, @now
	  )
	`)
	const insertState = db.prepare(`
	  INSERT OR IGNORE INTO scheduled_task_state (schedule_id, status, updated_at)
	  VALUES (?, 'disabled', ?)
	`)
	for (const row of legacySchedules) {
		insertSchedule.run({
			scheduleId: row.schedule_id,
			taskId: row.task_id,
			runAsUserId: row.run_as_user_id || 'system',
			triggerJson: JSON.stringify({ type: 'manual' }),
			policyJson: JSON.stringify({ runWhen: 'idle' }),
			now,
		})
		insertState.run(row.schedule_id, now)
	}

	db.exec(`
	  CREATE TABLE work_queue_migrated (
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
	db.exec(`
	  INSERT INTO work_queue_migrated (
	    id, schedule_id, task_id, run_as_user_id, title, inputs_json, dedupe_key, priority, run_mode,
	    status, eligible_at, claimed_at, started_at, finished_at, error, created_at, updated_at
	  )
	  SELECT
	    id,
	    task_id,
	    pipeline_id,
	    run_as_user_id,
	    ${selectColumn(columns, 'title', 'NULL')},
	    ${selectColumn(columns, 'inputs_json', "'{}'")},
	    ${selectColumn(columns, 'dedupe_key', 'NULL')},
	    ${selectColumn(columns, 'priority', '0')},
	    ${selectColumn(columns, 'run_mode', "'balanced'")},
	    status,
	    eligible_at,
	    claimed_at,
	    started_at,
	    finished_at,
	    error,
	    created_at,
	    updated_at
	  FROM work_queue
	  WHERE task_id IS NOT NULL
	    AND task_id <> ''
	    AND pipeline_id IS NOT NULL
	    AND pipeline_id <> ''
	`)
	db.exec(`DROP TABLE work_queue`)
	db.exec(`ALTER TABLE work_queue_migrated RENAME TO work_queue`)
}

function retireLegacyPipelineSchedules(db: DatabaseType): void {
	const now = Date.now()
	db.exec(`
	  UPDATE scheduled_tasks
	  SET enabled = 0,
	      updated_at = ${now}
	  WHERE id LIKE 'pipeline:%:cron'
	     OR id LIKE 'pipeline:%:stale'
	`)
	db.exec(`
	  UPDATE scheduled_task_state
	  SET status = 'disabled',
	      updated_at = ${now}
	  WHERE status != 'running'
	    AND (
	      schedule_id LIKE 'pipeline:%:cron'
	      OR schedule_id LIKE 'pipeline:%:stale'
	    )
	`)
}

function selectColumn(columns: Set<string>, name: string, fallback: string): string {
	return columns.has(name) ? name : fallback
}
