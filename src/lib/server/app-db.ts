import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { ASSISTANT_DIR } from './user-context.ts'

export const APP_DB_PATH = join(ASSISTANT_DIR, 'app.sqlite')

export type ScheduledTaskStatus = 'idle' | 'queued' | 'running' | 'backoff' | 'disabled'
export type WorkQueueStatus = 'queued' | 'claimed' | 'running' | 'done' | 'error' | 'cancelled'
export type TaskRunMode = 'manual' | 'scheduled' | 'queued' | 'sub-task'
export type TaskRunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type TaskRunStepStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped' | 'cancelled' | 'interrupted'
export type TaskRunStepResumePolicy = 'auto' | 'idempotent' | 'non_resumable'

export interface ScheduledTaskInput {
	id: string
	taskId: string
	runAsUserId: string
	trigger: unknown
	policy: unknown
	enabled?: boolean
}

export interface ScheduledTask {
	id: string
	taskId: string
	runAsUserId: string
	trigger: unknown
	policy: unknown
	enabled: boolean
	createdAt: number
	updatedAt: number
}

export interface ScheduledTaskState {
	scheduleId: string
	status: ScheduledTaskStatus
	lastStartedAt: number | null
	lastFinishedAt: number | null
	lastSuccessAt: number | null
	nextEligibleAt: number | null
	consecutiveFailures: number
	lastError: string | null
	updatedAt: number
}

export interface ScheduledTaskStatePatch {
	status?: ScheduledTaskStatus
	lastStartedAt?: number | null
	lastFinishedAt?: number | null
	lastSuccessAt?: number | null
	nextEligibleAt?: number | null
	consecutiveFailures?: number
	lastError?: string | null
}

export interface WorkItemInput {
	id?: string
	scheduleId: string
	taskId: string
	runAsUserId: string
	title?: string | null
	inputs?: Record<string, string>
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
}

export interface WorkItemCompletion {
	id: string
	scheduleId: string
}

export interface WorkItem {
	id: string
	scheduleId: string
	taskId: string
	runAsUserId: string
	title: string | null
	inputs: Record<string, string>
	dedupeKey: string | null
	priority: number
	status: WorkQueueStatus
	eligibleAt: number
	claimedAt: number | null
	startedAt: number | null
	finishedAt: number | null
	error: string | null
	createdAt: number
	updatedAt: number
}

export interface TaskRunInput {
	id?: string
	taskId: string
	taskHash?: string | null
	mode: TaskRunMode
	triggeringUserId?: string | null
	runAsUserId: string
	title?: string | null
	status?: TaskRunStatus
	inputs?: Record<string, string>
	workItemId?: string | null
}

export interface TaskRunPatch {
	status?: TaskRunStatus
	title?: string | null
	taskHash?: string | null
	currentStepId?: string | null
	startedAt?: number | null
	completedAt?: number | null
	outputArtifacts?: unknown[]
	error?: string | null
}

export interface TaskRun {
	id: string
	taskId: string
	taskHash: string | null
	mode: TaskRunMode
	triggeringUserId: string | null
	runAsUserId: string
	title: string | null
	status: TaskRunStatus
	currentStepId: string | null
	inputs: Record<string, string>
	outputArtifacts: unknown[]
	error: string | null
	workItemId: string | null
	createdAt: number
	startedAt: number | null
	completedAt: number | null
	updatedAt: number
}

export interface TaskRunStepInput {
	runId: string
	stepId: string
	stepType: string
	status?: TaskRunStepStatus
	inputArtifacts?: unknown[]
	outputArtifacts?: unknown[]
	timeoutSeconds?: number | null
	retryCount?: number
	requiresLlm?: boolean
	waitedForIdle?: boolean
	resumePolicy?: TaskRunStepResumePolicy
	idempotencyKey?: string | null
	error?: string | null
	startedAt?: number | null
	completedAt?: number | null
}

export interface TaskRunStep {
	runId: string
	stepId: string
	stepType: string
	status: TaskRunStepStatus
	inputArtifacts: unknown[]
	outputArtifacts: unknown[]
	timeoutSeconds: number | null
	retryCount: number
	requiresLlm: boolean
	waitedForIdle: boolean
	resumePolicy: TaskRunStepResumePolicy
	idempotencyKey: string | null
	error: string | null
	startedAt: number | null
	completedAt: number | null
	updatedAt: number
}

export interface TaskRunEvent {
	id: number
	runId: string
	stepId: string | null
	eventType: string
	payload: unknown
	createdAt: number
}

interface ScheduledTaskRow {
	id: string
	task_id: string
	run_as_user_id: string
	trigger_json: string
	policy_json: string
	enabled: number
	created_at: number
	updated_at: number
}

interface ScheduledTaskStateRow {
	schedule_id: string
	status: ScheduledTaskStatus
	last_started_at: number | null
	last_finished_at: number | null
	last_success_at: number | null
	next_eligible_at: number | null
	consecutive_failures: number
	last_error: string | null
	updated_at: number
}

interface WorkItemRow {
	id: string
	schedule_id: string
	task_id: string
	run_as_user_id: string
	title: string | null
	inputs_json: string
	dedupe_key: string | null
	priority: number
	status: WorkQueueStatus
	eligible_at: number
	claimed_at: number | null
	started_at: number | null
	finished_at: number | null
	error: string | null
	created_at: number
	updated_at: number
}

interface TaskRunRow {
	id: string
	task_id: string
	task_hash: string | null
	mode: TaskRunMode
	triggering_user_id: string | null
	run_as_user_id: string
	title: string | null
	status: TaskRunStatus
	current_step_id: string | null
	inputs_json: string
	output_artifacts_json: string
	error: string | null
	work_item_id: string | null
	created_at: number
	started_at: number | null
	completed_at: number | null
	updated_at: number
}

interface TaskRunStepRow {
	run_id: string
	step_id: string
	step_type: string
	status: TaskRunStepStatus
	input_artifacts_json: string
	output_artifacts_json: string
	timeout_seconds: number | null
	retry_count: number
	requires_llm: number
	waited_for_idle: number
	resume_policy: TaskRunStepResumePolicy
	idempotency_key: string | null
	error: string | null
	started_at: number | null
	completed_at: number | null
	updated_at: number
}

interface TaskRunEventRow {
	id: number
	run_id: string
	step_id: string | null
	event_type: string
	payload_json: string
	created_at: number
}

function encodeJson(value: unknown): string {
	return JSON.stringify(value ?? null)
}

function decodeJson<T = unknown>(value: string): T {
	return JSON.parse(value) as T
}

function mapScheduledTask(row: ScheduledTaskRow): ScheduledTask {
	return {
		id: row.id,
		taskId: row.task_id,
		runAsUserId: row.run_as_user_id,
		trigger: decodeJson(row.trigger_json),
		policy: decodeJson(row.policy_json),
		enabled: row.enabled === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function mapScheduledTaskState(row: ScheduledTaskStateRow): ScheduledTaskState {
	return {
		scheduleId: row.schedule_id,
		status: row.status,
		lastStartedAt: row.last_started_at,
		lastFinishedAt: row.last_finished_at,
		lastSuccessAt: row.last_success_at,
		nextEligibleAt: row.next_eligible_at,
		consecutiveFailures: row.consecutive_failures,
		lastError: row.last_error,
		updatedAt: row.updated_at,
	}
}

function mapWorkItem(row: WorkItemRow): WorkItem {
	return {
		id: row.id,
		scheduleId: row.schedule_id,
		taskId: row.task_id,
		runAsUserId: row.run_as_user_id,
		title: row.title,
		inputs: decodeJson<Record<string, string>>(row.inputs_json || '{}'),
		dedupeKey: row.dedupe_key,
		priority: row.priority,
		status: row.status,
		eligibleAt: row.eligible_at,
		claimedAt: row.claimed_at,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		error: row.error,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function mapTaskRun(row: TaskRunRow): TaskRun {
	return {
		id: row.id,
		taskId: row.task_id,
		taskHash: row.task_hash,
		mode: row.mode,
		triggeringUserId: row.triggering_user_id,
		runAsUserId: row.run_as_user_id,
		title: row.title,
		status: row.status,
		currentStepId: row.current_step_id,
		inputs: decodeJson<Record<string, string>>(row.inputs_json || '{}'),
		outputArtifacts: decodeJson<unknown[]>(row.output_artifacts_json || '[]'),
		error: row.error,
		workItemId: row.work_item_id,
		createdAt: row.created_at,
		startedAt: row.started_at,
		completedAt: row.completed_at,
		updatedAt: row.updated_at,
	}
}

function mapTaskRunStep(row: TaskRunStepRow): TaskRunStep {
	return {
		runId: row.run_id,
		stepId: row.step_id,
		stepType: row.step_type,
		status: row.status,
		inputArtifacts: decodeJson<unknown[]>(row.input_artifacts_json || '[]'),
		outputArtifacts: decodeJson<unknown[]>(row.output_artifacts_json || '[]'),
		timeoutSeconds: row.timeout_seconds,
		retryCount: row.retry_count,
		requiresLlm: row.requires_llm === 1,
		waitedForIdle: row.waited_for_idle === 1,
		resumePolicy: row.resume_policy,
		idempotencyKey: row.idempotency_key,
		error: row.error,
		startedAt: row.started_at,
		completedAt: row.completed_at,
		updatedAt: row.updated_at,
	}
}

function mapTaskRunEvent(row: TaskRunEventRow): TaskRunEvent {
	return {
		id: row.id,
		runId: row.run_id,
		stepId: row.step_id,
		eventType: row.event_type,
		payload: decodeJson(row.payload_json),
		createdAt: row.created_at,
	}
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

function buildAppHandle(db: DatabaseType) {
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
	    task_id    TEXT NOT NULL,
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
	    task_id    TEXT NOT NULL,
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
	const urlCacheColumns = db.prepare(`PRAGMA table_info(url_cache)`).all() as Array<{ name: string }>
	if (!urlCacheColumns.some((column) => column.name === 'in_flight')) {
		db.exec(`ALTER TABLE url_cache ADD COLUMN in_flight INTEGER NOT NULL DEFAULT 0 CHECK(in_flight IN (0, 1))`)
	}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_url_cache_created_at ON url_cache(created_at)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_url_cache_last_accessed ON url_cache(last_accessed)`)

	const stmts = {
		setAppSetting: db.prepare(`
		  INSERT INTO app_settings (key, value_json, updated_at)
		  VALUES (?, ?, ?)
		  ON CONFLICT(key) DO UPDATE SET
		    value_json = excluded.value_json,
		    updated_at = excluded.updated_at
		`),
		getAppSetting: db.prepare(`SELECT value_json FROM app_settings WHERE key = ?`),
		upsertScheduledTask: db.prepare(`
		  INSERT INTO scheduled_tasks (id, task_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at)
		  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		  ON CONFLICT(id) DO UPDATE SET
		    task_id = excluded.task_id,
		    run_as_user_id = excluded.run_as_user_id,
		    trigger_json = excluded.trigger_json,
		    policy_json = excluded.policy_json,
		    enabled = excluded.enabled,
		    updated_at = excluded.updated_at
		`),
		insertScheduledTaskState: db.prepare(`
		  INSERT INTO scheduled_task_state (schedule_id, status, updated_at)
		  VALUES (?, ?, ?)
		  ON CONFLICT(schedule_id) DO NOTHING
		`),
		syncScheduledTaskEnabledState: db.prepare(`
		  UPDATE scheduled_task_state
		  SET status = CASE
		        WHEN @enabled = 0 AND status != 'running' THEN 'disabled'
		        WHEN @enabled = 1 AND status = 'disabled' THEN 'idle'
		        ELSE status
		      END,
		      updated_at = @updatedAt
		  WHERE schedule_id = @scheduleId
		`),
		setScheduledTaskEnabled: db.prepare(`
		  UPDATE scheduled_tasks
		  SET enabled = @enabled,
		      updated_at = @updatedAt
		  WHERE id = @scheduleId
		`),
		updateScheduledTaskState: db.prepare(`
		  UPDATE scheduled_task_state
		  SET status = COALESCE(@status, status),
		      last_started_at = CASE WHEN @hasLastStartedAt THEN @lastStartedAt ELSE last_started_at END,
		      last_finished_at = CASE WHEN @hasLastFinishedAt THEN @lastFinishedAt ELSE last_finished_at END,
		      last_success_at = CASE WHEN @hasLastSuccessAt THEN @lastSuccessAt ELSE last_success_at END,
		      next_eligible_at = CASE WHEN @hasNextEligibleAt THEN @nextEligibleAt ELSE next_eligible_at END,
		      consecutive_failures = COALESCE(@consecutiveFailures, consecutive_failures),
		      last_error = CASE WHEN @hasLastError THEN @lastError ELSE last_error END,
		      updated_at = @updatedAt
		  WHERE schedule_id = @scheduleId
		`),
		getScheduledTask: db.prepare(`SELECT * FROM scheduled_tasks WHERE id = ?`),
		listScheduledTasks: db.prepare(`SELECT * FROM scheduled_tasks ORDER BY id ASC`),
		getScheduledTaskState: db.prepare(`SELECT * FROM scheduled_task_state WHERE schedule_id = ?`),
		enqueueWorkItem: db.prepare(`
		  INSERT INTO work_queue (
		    id, schedule_id, task_id, run_as_user_id, title, inputs_json, dedupe_key, priority, status, eligible_at, created_at, updated_at
		  )
		  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
		`),
		claimNextWorkItem: db.prepare(`
		  UPDATE work_queue
		  SET status = 'claimed',
		      claimed_at = @now,
		      updated_at = @now
		  WHERE id = (
		    SELECT id FROM work_queue
		    WHERE status = 'queued' AND eligible_at <= @now
		    ORDER BY priority DESC, created_at ASC
		    LIMIT 1
		  )
		  RETURNING *
		`),
		getActiveWorkItemForSchedule: db.prepare(`
		  SELECT * FROM work_queue
		  WHERE schedule_id = ? AND status IN ('queued', 'claimed', 'running')
		  ORDER BY created_at ASC
		  LIMIT 1
		`),
		listRunningWorkItems: db.prepare(`
		  SELECT * FROM work_queue
		  WHERE status IN ('claimed', 'running')
		  ORDER BY created_at ASC
		`),
		getActiveWorkItemByDedupeKey: db.prepare(`
		  SELECT * FROM work_queue
		  WHERE dedupe_key = ? AND status IN ('queued', 'claimed', 'running')
		  ORDER BY created_at ASC
		  LIMIT 1
		`),
		markWorkItemRunning: db.prepare(`
		  UPDATE work_queue
		  SET status = 'running',
		      started_at = @now,
		      updated_at = @now
		  WHERE id = @id AND status = 'claimed'
		  RETURNING *
		`),
		finishWorkItem: db.prepare(`
		  UPDATE work_queue
		  SET status = @status,
		      finished_at = @now,
		      error = @error,
		      updated_at = @now
		  WHERE id = @id AND status IN ('queued', 'claimed', 'running')
		  RETURNING *
		`),
		recoverInterruptedWorkItems: db.prepare(`
		  UPDATE work_queue
		  SET status = 'error',
		      finished_at = @now,
		      error = COALESCE(error, 'Process restarted before this scheduled work finished'),
		      updated_at = @now
		  WHERE status IN ('claimed', 'running')
		  RETURNING id, schedule_id AS scheduleId
		`),
		getWorkItem: db.prepare(`SELECT * FROM work_queue WHERE id = ?`),
		listWorkItems: db.prepare(`SELECT * FROM work_queue ORDER BY created_at ASC`),
		createTaskRun: db.prepare(`
		  INSERT INTO task_runs (
		    id, task_id, task_hash, mode, triggering_user_id, run_as_user_id, title, status, current_step_id,
		    inputs_json, output_artifacts_json, error, work_item_id, created_at, started_at, completed_at, updated_at
		  )
		  VALUES (
		    @id, @taskId, @taskHash, @mode, @triggeringUserId, @runAsUserId, @title, @status, NULL,
		    @inputsJson, '[]', NULL, @workItemId, @now, NULL, NULL, @now
		  )
		`),
		updateTaskRun: db.prepare(`
		  UPDATE task_runs
		  SET task_hash = @taskHash,
		      title = @title,
		      status = @status,
		      current_step_id = @currentStepId,
		      output_artifacts_json = @outputArtifactsJson,
		      error = @error,
		      started_at = @startedAt,
		      completed_at = @completedAt,
		      updated_at = @now
		  WHERE id = @id
		`),
		getTaskRun: db.prepare(`SELECT * FROM task_runs WHERE id = ?`),
		listTaskRuns: db.prepare(`SELECT * FROM task_runs ORDER BY updated_at DESC LIMIT ?`),
		listActiveTaskRuns: db.prepare(`
		  SELECT * FROM task_runs
		  WHERE status IN ('queued', 'running', 'waiting')
		  ORDER BY created_at ASC
		`),
		recoverInterruptedTaskRuns: db.prepare(`
		  UPDATE task_runs
		  SET status = 'interrupted',
		      completed_at = @now,
		      error = COALESCE(error, 'Process restarted before this task run finished'),
		      updated_at = @now
		  WHERE status IN ('running', 'waiting')
		  RETURNING *
		`),
		upsertTaskRunStep: db.prepare(`
		  INSERT INTO task_run_steps (
		    run_id, step_id, step_type, status, input_artifacts_json, output_artifacts_json,
		    timeout_seconds, retry_count, requires_llm, waited_for_idle, resume_policy,
		    idempotency_key, error, started_at, completed_at, updated_at
		  )
		  VALUES (
		    @runId, @stepId, @stepType, @status, @inputArtifactsJson, @outputArtifactsJson,
		    @timeoutSeconds, @retryCount, @requiresLlm, @waitedForIdle, @resumePolicy,
		    @idempotencyKey, @error, @startedAt, @completedAt, @now
		  )
		  ON CONFLICT(run_id, step_id) DO UPDATE SET
		    step_type = excluded.step_type,
		    status = excluded.status,
		    input_artifacts_json = excluded.input_artifacts_json,
		    output_artifacts_json = excluded.output_artifacts_json,
		    timeout_seconds = excluded.timeout_seconds,
		    retry_count = excluded.retry_count,
		    requires_llm = excluded.requires_llm,
		    waited_for_idle = excluded.waited_for_idle,
		    resume_policy = excluded.resume_policy,
		    idempotency_key = excluded.idempotency_key,
		    error = excluded.error,
		    started_at = excluded.started_at,
		    completed_at = excluded.completed_at,
		    updated_at = excluded.updated_at
		`),
		getTaskRunStep: db.prepare(`SELECT * FROM task_run_steps WHERE run_id = ? AND step_id = ?`),
		listTaskRunSteps: db.prepare(`SELECT * FROM task_run_steps WHERE run_id = ? ORDER BY updated_at ASC, step_id ASC`),
		appendTaskRunEvent: db.prepare(`
		  INSERT INTO task_run_events (run_id, step_id, event_type, payload_json, created_at)
		  VALUES (?, ?, ?, ?, ?)
		`),
		listTaskRunEvents: db.prepare(`
		  SELECT * FROM task_run_events
		  WHERE run_id = ?
		  ORDER BY created_at ASC, id ASC
		  LIMIT ?
		`),
	}

	function setAppSetting(key: string, value: unknown, now = Date.now()): void {
		stmts.setAppSetting.run(key, encodeJson(value), now)
	}

	function getAppSetting<T = unknown>(key: string): T | null {
		const row = stmts.getAppSetting.get(key) as { value_json: string } | undefined
		return row ? decodeJson<T>(row.value_json) : null
	}

	const upsertScheduledTaskTx = db.transaction((task: ScheduledTaskInput, now: number) => {
		const enabled = task.enabled === false ? 0 : 1
		stmts.upsertScheduledTask.run(
			task.id,
			task.taskId,
			task.runAsUserId,
			encodeJson(task.trigger),
			encodeJson(task.policy),
			enabled,
			now,
			now,
		)
		stmts.insertScheduledTaskState.run(task.id, enabled ? 'idle' : 'disabled', now)
		stmts.syncScheduledTaskEnabledState.run({ scheduleId: task.id, enabled, updatedAt: now })
	})

	function upsertScheduledTask(task: ScheduledTaskInput, now = Date.now()): void {
		upsertScheduledTaskTx(task, now)
	}

	function getScheduledTask(id: string): ScheduledTask | null {
		const row = stmts.getScheduledTask.get(id) as ScheduledTaskRow | undefined
		return row ? mapScheduledTask(row) : null
	}

	function listScheduledTasks(): ScheduledTask[] {
		return (stmts.listScheduledTasks.all() as ScheduledTaskRow[]).map(mapScheduledTask)
	}

	function setScheduledTaskEnabled(scheduleId: string, enabled: boolean, now = Date.now()): void {
		const enabledValue = enabled ? 1 : 0
		stmts.setScheduledTaskEnabled.run({ scheduleId, enabled: enabledValue, updatedAt: now })
		stmts.syncScheduledTaskEnabledState.run({ scheduleId, enabled: enabledValue, updatedAt: now })
	}

	function ensureScheduledTaskState(scheduleId: string, now = Date.now()): ScheduledTaskState {
		stmts.insertScheduledTaskState.run(scheduleId, 'idle', now)
		const row = stmts.getScheduledTaskState.get(scheduleId) as ScheduledTaskStateRow | undefined
		if (!row) throw new Error(`Scheduled task state could not be created for "${scheduleId}"`)
		return mapScheduledTaskState(row)
	}

	function getScheduledTaskState(scheduleId: string): ScheduledTaskState | null {
		const row = stmts.getScheduledTaskState.get(scheduleId) as ScheduledTaskStateRow | undefined
		return row ? mapScheduledTaskState(row) : null
	}

	function updateScheduledTaskState(scheduleId: string, patch: ScheduledTaskStatePatch, now = Date.now()): ScheduledTaskState | null {
		stmts.updateScheduledTaskState.run({
			scheduleId,
			status: patch.status ?? null,
			hasLastStartedAt: Object.hasOwn(patch, 'lastStartedAt') ? 1 : 0,
			lastStartedAt: patch.lastStartedAt ?? null,
			hasLastFinishedAt: Object.hasOwn(patch, 'lastFinishedAt') ? 1 : 0,
			lastFinishedAt: patch.lastFinishedAt ?? null,
			hasLastSuccessAt: Object.hasOwn(patch, 'lastSuccessAt') ? 1 : 0,
			lastSuccessAt: patch.lastSuccessAt ?? null,
			hasNextEligibleAt: Object.hasOwn(patch, 'nextEligibleAt') ? 1 : 0,
			nextEligibleAt: patch.nextEligibleAt ?? null,
			consecutiveFailures: patch.consecutiveFailures ?? null,
			hasLastError: Object.hasOwn(patch, 'lastError') ? 1 : 0,
			lastError: patch.lastError ?? null,
			updatedAt: now,
		})
		return getScheduledTaskState(scheduleId)
	}

	const enqueueWorkItemTx = db.transaction((item: WorkItemInput, now: number): WorkItem => {
		const dedupeKey = item.dedupeKey?.trim() || null
		if (dedupeKey) {
			const existing = stmts.getActiveWorkItemByDedupeKey.get(dedupeKey) as WorkItemRow | undefined
			if (existing) return mapWorkItem(existing)
		}
		const id = item.id ?? randomUUID()
		const inputs = Object.fromEntries(Object.entries(item.inputs ?? {}).map(([key, value]) => [key, String(value)]))
		stmts.enqueueWorkItem.run(
			id,
			item.scheduleId,
			item.taskId,
			item.runAsUserId,
			item.title?.trim() || null,
			encodeJson(inputs),
			dedupeKey,
			item.priority ?? 0,
			item.eligibleAt ?? now,
			now,
			now,
		)
		const row = stmts.getWorkItem.get(id) as WorkItemRow
		return mapWorkItem(row)
	})

	function enqueueWorkItem(item: WorkItemInput, now = Date.now()): WorkItem {
		return enqueueWorkItemTx(item, now)
	}

	function claimNextWorkItem(now = Date.now()): WorkItem | null {
		const row = stmts.claimNextWorkItem.get({ now }) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function getActiveWorkItemForSchedule(scheduleId: string): WorkItem | null {
		const row = stmts.getActiveWorkItemForSchedule.get(scheduleId) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function listRunningWorkItems(): WorkItem[] {
		return (stmts.listRunningWorkItems.all() as WorkItemRow[]).map(mapWorkItem)
	}

	function getActiveWorkItemByDedupeKey(dedupeKey: string): WorkItem | null {
		const row = stmts.getActiveWorkItemByDedupeKey.get(dedupeKey) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function markWorkItemRunning(id: string, now = Date.now()): WorkItem | null {
		const row = stmts.markWorkItemRunning.get({ id, now }) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function finishWorkItem(id: string, status: Extract<WorkQueueStatus, 'done' | 'error' | 'cancelled'>, error: string | null = null, now = Date.now()): WorkItem | null {
		const row = stmts.finishWorkItem.get({ id, status, error, now }) as WorkItemRow | undefined
		return row ? mapWorkItem(row) : null
	}

	function recoverInterruptedWorkItems(now = Date.now()): WorkItemCompletion[] {
		return stmts.recoverInterruptedWorkItems.all({ now }) as WorkItemCompletion[]
	}

	function listWorkItems(): WorkItem[] {
		return (stmts.listWorkItems.all() as WorkItemRow[]).map(mapWorkItem)
	}

	function createTaskRun(input: TaskRunInput, now = Date.now()): TaskRun {
		const id = input.id ?? randomUUID()
		const inputs = Object.fromEntries(Object.entries(input.inputs ?? {}).map(([key, value]) => [key, String(value)]))
		stmts.createTaskRun.run({
			id,
			taskId: input.taskId,
			taskHash: input.taskHash ?? null,
			mode: input.mode,
			triggeringUserId: input.triggeringUserId ?? null,
			runAsUserId: input.runAsUserId,
			title: input.title?.trim() || null,
			status: input.status ?? 'queued',
			inputsJson: encodeJson(inputs),
			workItemId: input.workItemId ?? null,
			now,
		})
		const row = stmts.getTaskRun.get(id) as TaskRunRow
		return mapTaskRun(row)
	}

	function getTaskRun(id: string): TaskRun | null {
		const row = stmts.getTaskRun.get(id) as TaskRunRow | undefined
		return row ? mapTaskRun(row) : null
	}

	function updateTaskRun(id: string, patch: TaskRunPatch, now = Date.now()): TaskRun | null {
		const current = getTaskRun(id)
		if (!current) return null
		const next: TaskRun = {
			...current,
			taskHash: Object.hasOwn(patch, 'taskHash') ? patch.taskHash ?? null : current.taskHash,
			title: Object.hasOwn(patch, 'title') ? patch.title?.trim() || null : current.title,
			status: patch.status ?? current.status,
			currentStepId: Object.hasOwn(patch, 'currentStepId') ? patch.currentStepId ?? null : current.currentStepId,
			outputArtifacts: patch.outputArtifacts ?? current.outputArtifacts,
			error: Object.hasOwn(patch, 'error') ? patch.error ?? null : current.error,
			startedAt: Object.hasOwn(patch, 'startedAt') ? patch.startedAt ?? null : current.startedAt,
			completedAt: Object.hasOwn(patch, 'completedAt') ? patch.completedAt ?? null : current.completedAt,
			updatedAt: now,
		}
		stmts.updateTaskRun.run({
			id,
			taskHash: next.taskHash,
			title: next.title,
			status: next.status,
			currentStepId: next.currentStepId,
			outputArtifactsJson: encodeJson(next.outputArtifacts),
			error: next.error,
			startedAt: next.startedAt,
			completedAt: next.completedAt,
			now,
		})
		return getTaskRun(id)
	}

	function listTaskRuns(limit = 50): TaskRun[] {
		return (stmts.listTaskRuns.all(Math.max(1, Math.floor(limit))) as TaskRunRow[]).map(mapTaskRun)
	}

	function listActiveTaskRuns(): TaskRun[] {
		return (stmts.listActiveTaskRuns.all() as TaskRunRow[]).map(mapTaskRun)
	}

	function recoverInterruptedTaskRuns(now = Date.now()): TaskRun[] {
		return (stmts.recoverInterruptedTaskRuns.all({ now }) as TaskRunRow[]).map(mapTaskRun)
	}

	function upsertTaskRunStep(input: TaskRunStepInput, now = Date.now()): TaskRunStep {
		const current = getTaskRunStep(input.runId, input.stepId)
		const has = (key: keyof TaskRunStepInput) => Object.hasOwn(input, key)
		stmts.upsertTaskRunStep.run({
			runId: input.runId,
			stepId: input.stepId,
			stepType: input.stepType,
			status: input.status ?? 'pending',
			inputArtifactsJson: encodeJson(input.inputArtifacts ?? current?.inputArtifacts ?? []),
			outputArtifactsJson: encodeJson(input.outputArtifacts ?? current?.outputArtifacts ?? []),
			timeoutSeconds: has('timeoutSeconds') ? input.timeoutSeconds ?? null : current?.timeoutSeconds ?? null,
			retryCount: input.retryCount ?? current?.retryCount ?? 0,
			requiresLlm: has('requiresLlm') ? (input.requiresLlm ? 1 : 0) : current?.requiresLlm ? 1 : 0,
			waitedForIdle: has('waitedForIdle') ? (input.waitedForIdle ? 1 : 0) : current?.waitedForIdle ? 1 : 0,
			resumePolicy: input.resumePolicy ?? current?.resumePolicy ?? 'auto',
			idempotencyKey: has('idempotencyKey') ? input.idempotencyKey ?? null : current?.idempotencyKey ?? null,
			error: has('error') ? input.error ?? null : current?.error ?? null,
			startedAt: has('startedAt') ? input.startedAt ?? null : current?.startedAt ?? null,
			completedAt: has('completedAt') ? input.completedAt ?? null : current?.completedAt ?? null,
			now,
		})
		const row = stmts.getTaskRunStep.get(input.runId, input.stepId) as TaskRunStepRow
		return mapTaskRunStep(row)
	}

	function getTaskRunStep(runId: string, stepId: string): TaskRunStep | null {
		const row = stmts.getTaskRunStep.get(runId, stepId) as TaskRunStepRow | undefined
		return row ? mapTaskRunStep(row) : null
	}

	function listTaskRunSteps(runId: string): TaskRunStep[] {
		return (stmts.listTaskRunSteps.all(runId) as TaskRunStepRow[]).map(mapTaskRunStep)
	}

	function appendTaskRunEvent(runId: string, eventType: string, payload: unknown, stepId: string | null = null, now = Date.now()): void {
		stmts.appendTaskRunEvent.run(runId, stepId, eventType, encodeJson(payload), now)
	}

	function listTaskRunEvents(runId: string, limit = 500): TaskRunEvent[] {
		return (stmts.listTaskRunEvents.all(runId, Math.max(1, Math.floor(limit))) as TaskRunEventRow[]).map(mapTaskRunEvent)
	}

	return {
		db,
		stmts,
		setAppSetting,
		getAppSetting,
		upsertScheduledTask,
		getScheduledTask,
		listScheduledTasks,
		setScheduledTaskEnabled,
		ensureScheduledTaskState,
		getScheduledTaskState,
		updateScheduledTaskState,
		enqueueWorkItem,
		claimNextWorkItem,
		getActiveWorkItemForSchedule,
		listRunningWorkItems,
		getActiveWorkItemByDedupeKey,
		markWorkItemRunning,
		finishWorkItem,
		recoverInterruptedWorkItems,
		listWorkItems,
		createTaskRun,
		getTaskRun,
		updateTaskRun,
		listTaskRuns,
		listActiveTaskRuns,
		recoverInterruptedTaskRuns,
		upsertTaskRunStep,
		getTaskRunStep,
		listTaskRunSteps,
		appendTaskRunEvent,
		listTaskRunEvents,
	}
}

export type AppHandle = ReturnType<typeof buildAppHandle>

export function createAppDb(path = APP_DB_PATH): AppHandle {
	if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	return buildAppHandle(db)
}

let appHandle: AppHandle | null = null

export function getAppHandle(): AppHandle {
	if (!appHandle) appHandle = createAppDb()
	return appHandle
}
