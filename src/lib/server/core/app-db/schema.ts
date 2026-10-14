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
	    last_endpoint TEXT,
	    created_at    INTEGER NOT NULL,
	    last_seen     INTEGER,
	    revoked       INTEGER NOT NULL DEFAULT 0
	  )
	`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_paired_devices_user ON paired_devices(user)`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS work_queue (
	    id             TEXT PRIMARY KEY,
	    schedule_id    TEXT NOT NULL,
	    playbook_id        TEXT NOT NULL,
	    run_as_user_id TEXT NOT NULL,
	    title          TEXT,
	    inputs_json    TEXT NOT NULL DEFAULT '{}',
	    dedupe_key     TEXT,
	    priority       INTEGER NOT NULL DEFAULT 0,
	    reasoning_effort TEXT,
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

	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_work_queue_ready ON work_queue(status, eligible_at, priority DESC, created_at ASC)`,
	)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_schedule_status ON work_queue(schedule_id, status)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_playbook_active ON work_queue(playbook_id, status, created_at)`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_work_queue_active_dedupe ON work_queue(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'claimed', 'running')`,
	)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS playbook_runs (
	    id                    TEXT PRIMARY KEY,
	    playbook_id               TEXT NOT NULL,
	    playbook_hash             TEXT,
	    reasoning_effort      TEXT,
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
	for (const table of ["work_queue", "playbook_runs"]) {
		const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
		if (!columns.some((column) => column.name === "reasoning_effort"))
			db.exec(`ALTER TABLE ${table} ADD COLUMN reasoning_effort TEXT`)
	}

	db.exec(`CREATE INDEX IF NOT EXISTS idx_playbook_runs_status_updated ON playbook_runs(status, updated_at DESC)`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_playbook_runs_playbook_updated ON playbook_runs(playbook_id, updated_at DESC)`,
	)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_playbook_runs_work_item ON playbook_runs(work_item_id) WHERE work_item_id IS NOT NULL`,
	)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS playbook_run_steps (
	    run_id                TEXT NOT NULL REFERENCES playbook_runs(id) ON DELETE CASCADE,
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
	db.exec(`CREATE INDEX IF NOT EXISTS idx_playbook_run_steps_status ON playbook_run_steps(run_id, status)`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS playbook_run_events (
	    id           INTEGER PRIMARY KEY AUTOINCREMENT,
	    run_id       TEXT NOT NULL REFERENCES playbook_runs(id) ON DELETE CASCADE,
	    step_id      TEXT,
	    event_type   TEXT NOT NULL,
	    payload_json TEXT NOT NULL,
	    created_at   INTEGER NOT NULL
	  )
	`)
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_playbook_run_events_run_created ON playbook_run_events(run_id, created_at, id)`,
	)
}
