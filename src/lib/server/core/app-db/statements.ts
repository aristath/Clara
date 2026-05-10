import type { Database as DatabaseType } from 'better-sqlite3'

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
		  SET status = 'queued',
		      claimed_at = NULL,
		      started_at = NULL,
		      error = COALESCE(error, 'Process restarted before this task work finished; queued to resume'),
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
		upsertWorkingMemory: db.prepare(`
		  INSERT INTO working_memories (memory_id, user_id, status, event_at, active_until, created_at, updated_at)
		  VALUES (@memoryId, @userId, @status, @eventAt, @activeUntil, @now, @now)
		  ON CONFLICT(memory_id) DO UPDATE SET
		    user_id = excluded.user_id,
		    status = excluded.status,
		    event_at = excluded.event_at,
		    active_until = excluded.active_until,
		    updated_at = excluded.updated_at
		`),
		getWorkingMemory: db.prepare(`SELECT * FROM working_memories WHERE memory_id = ?`),
		listActiveWorkingMemories: db.prepare(`
		  SELECT * FROM working_memories
		  WHERE user_id = ?
		    AND status = 'active'
		    AND (active_until IS NULL OR active_until > ?)
		  ORDER BY COALESCE(event_at, active_until, created_at) ASC, created_at ASC
		  LIMIT ?
		`),
		listExpiredWorkingMemories: db.prepare(`
		  SELECT * FROM working_memories
		  WHERE status = 'active'
		    AND active_until IS NOT NULL
		    AND active_until <= ?
		  ORDER BY active_until ASC, created_at ASC
		  LIMIT ?
		`),
		updateWorkingMemory: db.prepare(`
		  UPDATE working_memories
		  SET status = COALESCE(@status, status),
		      event_at = CASE WHEN @hasEventAt THEN @eventAt ELSE event_at END,
		      active_until = CASE WHEN @hasActiveUntil THEN @activeUntil ELSE active_until END,
		      updated_at = @now
		  WHERE memory_id = @memoryId
		  RETURNING *
		`),
		insertProactiveAction: db.prepare(`
		  INSERT INTO proactive_actions (
		    id, user_id, memory_id, kind, due_at, status, payload_json, attempts,
		    claimed_at, completed_at, last_error, created_at, updated_at
		  )
		  VALUES (
		    @id, @userId, @memoryId, @kind, @dueAt, 'pending', @payloadJson, 0,
		    NULL, NULL, NULL, @now, @now
		  )
		`),
		getProactiveAction: db.prepare(`SELECT * FROM proactive_actions WHERE id = ?`),
		listProactiveActionsForMemory: db.prepare(`
		  SELECT * FROM proactive_actions
		  WHERE memory_id = ?
		  ORDER BY due_at ASC, created_at ASC
		`),
		claimDueProactiveAction: db.prepare(`
		  UPDATE proactive_actions
		  SET status = 'claimed',
		      attempts = attempts + 1,
		      claimed_at = @now,
		      last_error = NULL,
		      updated_at = @now
		  WHERE id = (
		    SELECT id FROM proactive_actions
		    WHERE due_at <= @now
		      AND (
		        status = 'pending'
		        OR (status = 'claimed' AND claimed_at IS NOT NULL AND claimed_at <= @staleBefore)
		      )
		    ORDER BY due_at ASC, created_at ASC
		    LIMIT 1
		  )
		  RETURNING *
		`),
		completeProactiveAction: db.prepare(`
		  UPDATE proactive_actions
		  SET status = 'done',
		      completed_at = @now,
		      last_error = NULL,
		      updated_at = @now
		  WHERE id = @id AND status = 'claimed'
		  RETURNING *
		`),
		failProactiveAction: db.prepare(`
		  UPDATE proactive_actions
		  SET status = @status,
		      due_at = CASE WHEN @status = 'pending' THEN @dueAt ELSE due_at END,
		      claimed_at = CASE WHEN @status = 'pending' THEN NULL ELSE claimed_at END,
		      completed_at = CASE WHEN @status = 'error' THEN @now ELSE completed_at END,
		      last_error = @lastError,
		      updated_at = @now
		  WHERE id = @id AND status = 'claimed'
		  RETURNING *
		`),
		cancelProactiveActionsForMemory: db.prepare(`
		  UPDATE proactive_actions
		  SET status = 'cancelled',
		      completed_at = @now,
		      updated_at = @now
		  WHERE memory_id = @memoryId AND status IN ('pending', 'claimed')
		`),
	}
}

export type AppStatements = ReturnType<typeof prepareAppStatements>
