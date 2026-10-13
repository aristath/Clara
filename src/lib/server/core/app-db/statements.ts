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
		enqueueWorkItem: db.prepare(`
		  INSERT INTO work_queue (
		    id, schedule_id, task_id, run_as_user_id, title, inputs_json, dedupe_key, priority, run_mode, status, eligible_at, created_at, updated_at
		  )
		  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
		`),
		claimNextWorkItem: db.prepare(`
		  UPDATE work_queue
		  SET status = 'claimed',
		      claimed_at = @now,
		      updated_at = @now
		  WHERE id = (
		    SELECT id FROM work_queue
		    WHERE status = 'queued' AND eligible_at <= @now AND schedule_id NOT GLOB 'task:*:cron' AND schedule_id NOT GLOB 'task:*:stale'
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
		getActiveWorkItemForTask: db.prepare(`
		  SELECT * FROM work_queue
		  WHERE task_id = ? AND status IN ('queued', 'claimed', 'running') AND schedule_id NOT GLOB 'task:*:cron' AND schedule_id NOT GLOB 'task:*:stale'
		  ORDER BY created_at ASC
		  LIMIT 1
		`),
		listRunningWorkItems: db.prepare(`
		  SELECT * FROM work_queue
		  WHERE status IN ('claimed', 'running') AND schedule_id NOT GLOB 'task:*:cron' AND schedule_id NOT GLOB 'task:*:stale'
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
		  SET status = 'queued',
		      claimed_at = NULL,
		      started_at = NULL,
		      error = COALESCE(error, 'Process restarted before this task work finished; queued to resume'),
		      updated_at = @now
		  WHERE status IN ('claimed', 'running') AND schedule_id NOT GLOB 'task:*:cron' AND schedule_id NOT GLOB 'task:*:stale'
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
		requeueInterruptedTaskRuns: db.prepare(`
		  UPDATE task_runs
		  SET status = 'queued',
		      current_step_id = NULL,
		      error = COALESCE(error, 'Process restarted before this task run finished; queued to resume'),
		      updated_at = @now
		  WHERE status IN ('running', 'waiting')
		    AND EXISTS (
		      SELECT 1 FROM work_queue
		      WHERE work_queue.id = task_runs.work_item_id
		        AND work_queue.status = 'queued'
		    )
		  RETURNING *
		`),
		interruptOrphanedTaskRuns: db.prepare(`
		  UPDATE task_runs
		  SET status = 'interrupted',
		      current_step_id = NULL,
		      completed_at = @now,
		      error = COALESCE(error, 'Process restarted before this task run finished'),
		      updated_at = @now
		  WHERE status IN ('queued', 'running', 'waiting')
		    AND NOT EXISTS (
		      SELECT 1 FROM work_queue
		      WHERE work_queue.id = task_runs.work_item_id
		        AND work_queue.status = 'queued'
		    )
		  RETURNING *
		`),
		recoverInterruptedTaskRunSteps: db.prepare(`
		  UPDATE task_run_steps
		  SET status = 'interrupted',
		      completed_at = COALESCE(completed_at, @now),
		      error = COALESCE(error, 'Process restarted before this task run finished'),
		      updated_at = @now
		  WHERE run_id = @runId AND status IN ('pending', 'running', 'waiting')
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
		listTaskRunSteps: db.prepare(
			`SELECT * FROM task_run_steps WHERE run_id = ? ORDER BY updated_at ASC, step_id ASC`,
		),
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
}

export type AppStatements = ReturnType<typeof prepareAppStatements>
