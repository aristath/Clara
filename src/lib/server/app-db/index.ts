import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { ASSISTANT_DIR } from '../user-context.ts'
import {
	decodeJson,
	encodeJson,
	mapScheduledTask,
	mapScheduledTaskState,
	mapTaskRun,
	mapTaskRunEvent,
	mapTaskRunStep,
	mapWorkItem,
} from './mappers'
import { initializeAppSchema } from './schema'
import type {
	ScheduledTask,
	ScheduledTaskInput,
	ScheduledTaskRow,
	ScheduledTaskState,
	ScheduledTaskStatePatch,
	ScheduledTaskStateRow,
	TaskRun,
	TaskRunEvent,
	TaskRunEventRow,
	TaskRunInput,
	TaskRunPatch,
	TaskRunRow,
	TaskRunStep,
	TaskRunStepInput,
	TaskRunStepRow,
	WorkItem,
	WorkItemCompletion,
	WorkItemInput,
	WorkItemRow,
	WorkQueueStatus,
} from './types'

export type {
	ScheduledTask,
	ScheduledTaskInput,
	ScheduledTaskState,
	ScheduledTaskStatePatch,
	ScheduledTaskStatus,
	TaskRun,
	TaskRunEvent,
	TaskRunInput,
	TaskRunMode,
	TaskRunPatch,
	TaskRunStatus,
	TaskRunStep,
	TaskRunStepInput,
	TaskRunStepResumePolicy,
	TaskRunStepStatus,
	WorkItem,
	WorkItemCompletion,
	WorkItemInput,
	WorkQueueStatus,
} from './types'

export const APP_DB_PATH = join(ASSISTANT_DIR, 'app.sqlite')

function buildAppHandle(db: DatabaseType) {
	initializeAppSchema(db)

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
