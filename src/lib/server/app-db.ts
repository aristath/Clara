import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { ASSISTANT_DIR } from './user-context'
import type { PipelineDefinition, TaskDefinition } from '$lib/types/task-pipeline'

export const APP_DB_PATH = join(ASSISTANT_DIR, 'app.sqlite')

export type ScheduledTaskStatus = 'idle' | 'queued' | 'running' | 'backoff' | 'disabled'
export type WorkQueueStatus = 'queued' | 'claimed' | 'running' | 'done' | 'error' | 'cancelled'

export interface ScheduledTaskInput {
	id: string
	pipelineId: string
	runAsUserId: string
	trigger: unknown
	policy: unknown
	enabled?: boolean
}

export interface ScheduledTask {
	id: string
	pipelineId: string
	runAsUserId: string
	trigger: unknown
	policy: unknown
	enabled: boolean
	createdAt: number
	updatedAt: number
}

export interface ScheduledTaskState {
	taskId: string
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
	taskId: string
	pipelineId: string
	runAsUserId: string
	title?: string | null
	inputs?: Record<string, string>
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
}

export interface WorkItemCompletion {
	id: string
	taskId: string
}

export interface WorkItem {
	id: string
	taskId: string
	pipelineId: string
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

interface DefinitionRow {
	id: string
	name: string
	definition_json: string
	created_at: number
	updated_at: number
}

interface ScheduledTaskRow {
	id: string
	pipeline_id: string
	run_as_user_id: string
	trigger_json: string
	policy_json: string
	enabled: number
	created_at: number
	updated_at: number
}

interface ScheduledTaskStateRow {
	task_id: string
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
	task_id: string
	pipeline_id: string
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

function encodeJson(value: unknown): string {
	return JSON.stringify(value ?? null)
}

function decodeJson<T = unknown>(value: string): T {
	return JSON.parse(value) as T
}

function mapScheduledTask(row: ScheduledTaskRow): ScheduledTask {
	return {
		id: row.id,
		pipelineId: row.pipeline_id,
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
		taskId: row.task_id,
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
		taskId: row.task_id,
		pipelineId: row.pipeline_id,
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

function mapDefinition<T>(row: DefinitionRow): T {
	return decodeJson<T>(row.definition_json)
}

function columnNames(db: DatabaseType, table: string): Set<string> {
	return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((col) => col.name))
}

function renameColumnIfPresent(db: DatabaseType, table: string, from: string, to: string): void {
	const columns = columnNames(db, table)
	if (columns.has(from) && !columns.has(to)) {
		db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`)
	}
}

function buildAppHandle(db: DatabaseType) {
	db.pragma('journal_mode = WAL')
	db.pragma('foreign_keys = ON')

	db.exec(`DROP TABLE IF EXISTS workflow_definitions`)
	db.exec(`DROP TABLE IF EXISTS pipeline_legacy_definitions`)

	db.exec(`
	  CREATE TABLE IF NOT EXISTS app_settings (
	    key        TEXT PRIMARY KEY,
	    value_json TEXT NOT NULL,
	    updated_at INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS task_definitions (
	    id              TEXT PRIMARY KEY,
	    name            TEXT NOT NULL,
	    definition_json TEXT NOT NULL,
	    created_at      INTEGER NOT NULL,
	    updated_at      INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS pipeline_definitions (
	    id              TEXT PRIMARY KEY,
	    name            TEXT NOT NULL,
	    definition_json TEXT NOT NULL,
	    created_at      INTEGER NOT NULL,
	    updated_at      INTEGER NOT NULL
	  )
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS scheduled_tasks (
	    id             TEXT PRIMARY KEY,
	    pipeline_id    TEXT NOT NULL,
	    run_as_user_id TEXT NOT NULL,
	    trigger_json   TEXT NOT NULL,
	    policy_json    TEXT NOT NULL,
	    enabled        INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
	    created_at     INTEGER NOT NULL,
	    updated_at     INTEGER NOT NULL
	  )
	`)
	renameColumnIfPresent(db, 'scheduled_tasks', 'workflow_id', 'pipeline_id')
	db.exec(`CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_enabled ON scheduled_tasks(enabled, pipeline_id)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS scheduled_task_state (
	    task_id              TEXT PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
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
	db.exec(`CREATE INDEX IF NOT EXISTS idx_task_state_eligible ON scheduled_task_state(status, next_eligible_at)`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS work_queue (
	    id             TEXT PRIMARY KEY,
	    task_id        TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
	    pipeline_id    TEXT NOT NULL,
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
	renameColumnIfPresent(db, 'work_queue', 'workflow_id', 'pipeline_id')
	const workQueueCols = db.prepare(`PRAGMA table_info(work_queue)`).all() as Array<{ name: string }>
	if (!workQueueCols.some((col) => col.name === 'title')) {
		db.exec(`ALTER TABLE work_queue ADD COLUMN title TEXT`)
	}
	if (!workQueueCols.some((col) => col.name === 'inputs_json')) {
		db.exec(`ALTER TABLE work_queue ADD COLUMN inputs_json TEXT NOT NULL DEFAULT '{}'`)
	}
	if (!workQueueCols.some((col) => col.name === 'dedupe_key')) {
		db.exec(`ALTER TABLE work_queue ADD COLUMN dedupe_key TEXT`)
	}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_ready ON work_queue(status, eligible_at, priority DESC, created_at ASC)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_task_status ON work_queue(task_id, status)`)
	db.exec(`CREATE INDEX IF NOT EXISTS idx_work_queue_active_dedupe ON work_queue(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'claimed', 'running')`)
	db.exec(`
	  DELETE FROM work_queue WHERE task_id LIKE 'workflow:%';
	  DELETE FROM scheduled_task_state WHERE task_id LIKE 'workflow:%';
	  DELETE FROM scheduled_tasks WHERE id LIKE 'workflow:%';
	`)

	const stmts = {
		setAppSetting: db.prepare(`
		  INSERT INTO app_settings (key, value_json, updated_at)
		  VALUES (?, ?, ?)
		  ON CONFLICT(key) DO UPDATE SET
		    value_json = excluded.value_json,
		    updated_at = excluded.updated_at
		`),
		getAppSetting: db.prepare(`SELECT value_json FROM app_settings WHERE key = ?`),
		upsertTaskDefinition: db.prepare(`
		  INSERT INTO task_definitions (id, name, definition_json, created_at, updated_at)
		  VALUES (?, ?, ?, ?, ?)
		  ON CONFLICT(id) DO UPDATE SET
		    name = excluded.name,
		    definition_json = excluded.definition_json,
		    updated_at = excluded.updated_at
		`),
		getTaskDefinition: db.prepare(`SELECT * FROM task_definitions WHERE id = ?`),
		listTaskDefinitions: db.prepare(`SELECT * FROM task_definitions ORDER BY name COLLATE NOCASE ASC, id ASC`),
		deleteTaskDefinition: db.prepare(`DELETE FROM task_definitions WHERE id = ?`),
		upsertPipelineDefinition: db.prepare(`
		  INSERT INTO pipeline_definitions (id, name, definition_json, created_at, updated_at)
		  VALUES (?, ?, ?, ?, ?)
		  ON CONFLICT(id) DO UPDATE SET
		    name = excluded.name,
		    definition_json = excluded.definition_json,
		    updated_at = excluded.updated_at
		`),
		getPipelineDefinition: db.prepare(`SELECT * FROM pipeline_definitions WHERE id = ?`),
		listPipelineDefinitions: db.prepare(`SELECT * FROM pipeline_definitions ORDER BY name COLLATE NOCASE ASC, id ASC`),
		deletePipelineDefinition: db.prepare(`DELETE FROM pipeline_definitions WHERE id = ?`),
		upsertScheduledTask: db.prepare(`
		  INSERT INTO scheduled_tasks (id, pipeline_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at)
		  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		  ON CONFLICT(id) DO UPDATE SET
		    pipeline_id = excluded.pipeline_id,
		    run_as_user_id = excluded.run_as_user_id,
		    trigger_json = excluded.trigger_json,
		    policy_json = excluded.policy_json,
		    enabled = excluded.enabled,
		    updated_at = excluded.updated_at
		`),
		insertScheduledTaskState: db.prepare(`
		  INSERT INTO scheduled_task_state (task_id, status, updated_at)
		  VALUES (?, ?, ?)
		  ON CONFLICT(task_id) DO NOTHING
		`),
		syncScheduledTaskEnabledState: db.prepare(`
		  UPDATE scheduled_task_state
		  SET status = CASE
		        WHEN @enabled = 0 AND status != 'running' THEN 'disabled'
		        WHEN @enabled = 1 AND status = 'disabled' THEN 'idle'
		        ELSE status
		      END,
		      updated_at = @updatedAt
		  WHERE task_id = @taskId
		`),
		setScheduledTaskEnabled: db.prepare(`
		  UPDATE scheduled_tasks
		  SET enabled = @enabled,
		      updated_at = @updatedAt
		  WHERE id = @taskId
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
		  WHERE task_id = @taskId
		`),
		getScheduledTask: db.prepare(`SELECT * FROM scheduled_tasks WHERE id = ?`),
		listScheduledTasks: db.prepare(`SELECT * FROM scheduled_tasks ORDER BY id ASC`),
		getScheduledTaskState: db.prepare(`SELECT * FROM scheduled_task_state WHERE task_id = ?`),
		enqueueWorkItem: db.prepare(`
		  INSERT INTO work_queue (
		    id, task_id, pipeline_id, run_as_user_id, title, inputs_json, dedupe_key, priority, status, eligible_at, created_at, updated_at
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
		getActiveWorkItemForTask: db.prepare(`
		  SELECT * FROM work_queue
		  WHERE task_id = ? AND status IN ('queued', 'claimed', 'running')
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
		  RETURNING id, task_id AS taskId
		`),
		getWorkItem: db.prepare(`SELECT * FROM work_queue WHERE id = ?`),
		listWorkItems: db.prepare(`SELECT * FROM work_queue ORDER BY created_at ASC`),
	}

	function setAppSetting(key: string, value: unknown, now = Date.now()): void {
		stmts.setAppSetting.run(key, encodeJson(value), now)
	}

	function getAppSetting<T = unknown>(key: string): T | null {
		const row = stmts.getAppSetting.get(key) as { value_json: string } | undefined
		return row ? decodeJson<T>(row.value_json) : null
	}

	function upsertTaskDefinition(task: TaskDefinition, now = Date.now()): TaskDefinition {
		stmts.upsertTaskDefinition.run(task.id, task.name, encodeJson(task), now, now)
		return task
	}

	function getTaskDefinition(id: string): TaskDefinition | null {
		const row = stmts.getTaskDefinition.get(id) as DefinitionRow | undefined
		return row ? mapDefinition<TaskDefinition>(row) : null
	}

	function listTaskDefinitions(): TaskDefinition[] {
		return (stmts.listTaskDefinitions.all() as DefinitionRow[]).map((row) => mapDefinition<TaskDefinition>(row))
	}

	function deleteTaskDefinition(id: string): boolean {
		const result = stmts.deleteTaskDefinition.run(id)
		return result.changes > 0
	}

	function upsertPipelineDefinition(pipeline: PipelineDefinition, now = Date.now()): PipelineDefinition {
		stmts.upsertPipelineDefinition.run(pipeline.id, pipeline.name, encodeJson(pipeline), now, now)
		return pipeline
	}

	function getPipelineDefinition(id: string): PipelineDefinition | null {
		const row = stmts.getPipelineDefinition.get(id) as DefinitionRow | undefined
		return row ? mapDefinition<PipelineDefinition>(row) : null
	}

	function listPipelineDefinitions(): PipelineDefinition[] {
		return (stmts.listPipelineDefinitions.all() as DefinitionRow[]).map((row) => mapDefinition<PipelineDefinition>(row))
	}

	function deletePipelineDefinition(id: string): boolean {
		const result = stmts.deletePipelineDefinition.run(id)
		return result.changes > 0
	}

	const upsertScheduledTaskTx = db.transaction((task: ScheduledTaskInput, now: number) => {
		const enabled = task.enabled === false ? 0 : 1
		stmts.upsertScheduledTask.run(
			task.id,
			task.pipelineId,
			task.runAsUserId,
			encodeJson(task.trigger),
			encodeJson(task.policy),
			enabled,
			now,
			now,
		)
		stmts.insertScheduledTaskState.run(task.id, enabled ? 'idle' : 'disabled', now)
		stmts.syncScheduledTaskEnabledState.run({ taskId: task.id, enabled, updatedAt: now })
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

	function setScheduledTaskEnabled(taskId: string, enabled: boolean, now = Date.now()): void {
		const enabledValue = enabled ? 1 : 0
		stmts.setScheduledTaskEnabled.run({ taskId, enabled: enabledValue, updatedAt: now })
		stmts.syncScheduledTaskEnabledState.run({ taskId, enabled: enabledValue, updatedAt: now })
	}

	function ensureScheduledTaskState(taskId: string, now = Date.now()): ScheduledTaskState {
		stmts.insertScheduledTaskState.run(taskId, 'idle', now)
		const row = stmts.getScheduledTaskState.get(taskId) as ScheduledTaskStateRow | undefined
		if (!row) throw new Error(`Scheduled task state could not be created for "${taskId}"`)
		return mapScheduledTaskState(row)
	}

	function getScheduledTaskState(taskId: string): ScheduledTaskState | null {
		const row = stmts.getScheduledTaskState.get(taskId) as ScheduledTaskStateRow | undefined
		return row ? mapScheduledTaskState(row) : null
	}

	function updateScheduledTaskState(taskId: string, patch: ScheduledTaskStatePatch, now = Date.now()): ScheduledTaskState | null {
		stmts.updateScheduledTaskState.run({
			taskId,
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
		return getScheduledTaskState(taskId)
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
			item.taskId,
			item.pipelineId,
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

	function getActiveWorkItemForTask(taskId: string): WorkItem | null {
		const row = stmts.getActiveWorkItemForTask.get(taskId) as WorkItemRow | undefined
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

	return {
		db,
		stmts,
		setAppSetting,
		getAppSetting,
		upsertTaskDefinition,
		getTaskDefinition,
		listTaskDefinitions,
		deleteTaskDefinition,
		upsertPipelineDefinition,
		getPipelineDefinition,
		listPipelineDefinitions,
		deletePipelineDefinition,
		upsertScheduledTask,
		getScheduledTask,
		listScheduledTasks,
		setScheduledTaskEnabled,
		ensureScheduledTaskState,
		getScheduledTaskState,
		updateScheduledTaskState,
		enqueueWorkItem,
		claimNextWorkItem,
		getActiveWorkItemForTask,
		listRunningWorkItems,
		getActiveWorkItemByDedupeKey,
		markWorkItemRunning,
		finishWorkItem,
		recoverInterruptedWorkItems,
		listWorkItems,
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
